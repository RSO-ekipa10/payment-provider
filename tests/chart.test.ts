import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { LOG_LEVELS } from "../src/config.js";

// What the chart's files say about the metrics port, the address of the traces and the image. A chart without the scrape
// annotations, the port name, the NetworkPolicy rule or the variable still lints and renders; Prometheus then scrapes
// nothing and the traces go nowhere, without a word.

const chart = (path: string): string => readFileSync(new URL(`../helm/${path}`, import.meta.url), "utf8");

interface Values {
  image: { digest: string };
  service: { port: number };
  metrics: { port: number };
  tracing: { endpoint: string };
  env: Record<string, string>;
  runtime: { LOG_LEVEL: string };
  networkPolicy: {
    enabled: boolean;
    metrics: { namespace: string };
    egress: { paymentsPort: number; traces: { namespace: string; port: number } };
  };
}

interface Schema {
  required?: string[];
  additionalProperties?: boolean;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  propertyNames?: { not?: { pattern?: string; enum?: string[] } };
  properties?: Record<string, Schema>;
}

const values = parse(chart("values.yaml")) as Values;
const schema = JSON.parse(chart("values.schema.json")) as Schema;
const property = (...path: string[]): Schema => path.reduce<Schema>((node, key) => node.properties?.[key] ?? {}, schema);
const deployment = chart("templates/deployment.yaml");
const configmap = chart("templates/configmap.yaml");

/** The ingress rules of the policy template: the text from each "- from:" to the next. */
const [incoming = "", outgoing = ""] = chart("templates/networkpolicy.yaml").split(/^ {2}egress:$/m);
const rules = incoming.split(/^ {4}- from:\n/m).slice(1);
const ruleFor = (port: string): string => rules.find((rule) => new RegExp(`^ {8}- port: ${port}$`, "m").test(rule)) ?? "";

describe("the metrics port of the Pod", () => {
  it("defaults to 9464, away from the API port", () => {
    expect(values.metrics.port).toBe(9464);
    expect(values.service.port).not.toBe(values.metrics.port);
  });

  it("is the container port named metrics, taken from metrics.port", () => {
    expect(deployment).toMatch(/^ {12}- name: metrics\n {14}containerPort: \{\{ \.Values\.metrics\.port \}\}$/m);
  });

  it("is told to Prometheus by three annotations on the Pod", () => {
    const annotations = /^ {6}annotations:\n((?: {8}.*\n)+)/m.exec(deployment)?.[1] ?? "";
    expect(annotations).toContain('prometheus.io/scrape: "true"\n');
    expect(annotations).toContain("prometheus.io/port: {{ .Values.metrics.port | quote }}\n");
    expect(annotations).toContain("prometheus.io/path: /metrics\n");
  });

  it("reaches the service as METRICS_PORT from the same value, never through env", () => {
    expect(configmap).toMatch(/^ {2}METRICS_PORT: \{\{ \.Values\.metrics\.port \| quote \}\}$/m);
    expect(Object.keys(values.env)).not.toContain("METRICS_PORT");
    expect(property("env").propertyNames?.not?.enum).toEqual(expect.arrayContaining(["PORT", "METRICS_PORT"]));
  });

  it("stops the rendering when it is the API port", () => {
    expect(configmap).toMatch(/^\{\{- if eq \(int \.Values\.metrics\.port\) \(int \.Values\.service\.port\) \}\}\n\{\{- fail "/);
  });

  it("is no port of the Service, which has http alone", () => {
    const ports = chart("templates/service.yaml").split(/^ {2}ports:\n/m)[1] ?? "";
    expect([...ports.matchAll(/^ {4}- name: (\S+)$/gm)].map((match) => match[1])).toEqual(["http"]);
  });
});

describe("the address of the traces", () => {
  it("is empty by default, and reaches the service as OTEL_EXPORTER_OTLP_ENDPOINT only when it is not", () => {
    expect(values.tracing).toEqual({ endpoint: "" });
    expect(configmap).toMatch(/^ {2}\{\{- with \.Values\.tracing\.endpoint \}\}\n {2}OTEL_EXPORTER_OTLP_ENDPOINT: \{\{ \. \| quote \}\}\n {2}\{\{- end \}\}$/m);
    expect(schema.required).toContain("tracing");
  });

  it("is an http or https URL without a login, which the ConfigMap would show, or a query, which the service refuses", () => {
    const endpoint = new RegExp(property("tracing", "endpoint").pattern ?? "$^");
    for (const url of ["", "http://tempo.monitoring:4318", "https://traces.example/otlp"]) expect(endpoint.test(url), url).toBe(true);
    for (const url of ["tempo:4318", "grpc://tempo:4317", "https://user:password@traces.example", "http://tempo:4318 ", "http://tempo:4318?a=b"]) {
      expect(endpoint.test(url), url).toBe(false);
    }
  });

  it("is no key of env, and neither is the version, which the image sets", () => {
    expect(property("env").propertyNames?.not?.enum).toEqual(expect.arrayContaining(["OTEL_EXPORTER_OTLP_ENDPOINT", "SERVICE_VERSION"]));
  });
});

describe("the Secret", () => {
  const code = deployment.replace(/^\s*#.*\n/gm, "");

  it("reaches the service as files and never as environment variables", () => {
    expect(code).not.toMatch(/secretRef|secretKeyRef/);
    expect(code).toContain("- name: app-secrets\n          secret:\n            secretName: {{ .Values.existingSecret }}\n            optional: true\n            defaultMode: 0400\n");
    expect(parse(chart("values.yaml"))).toMatchObject({ existingSecret: "payment-provider-env" });
  });

  it("is mounted read-only in the directory that SECRETS_DIR names, which env cannot change", () => {
    expect(code).toContain("- name: app-secrets\n              mountPath: /run/secrets/app\n              readOnly: true\n");
    expect(code).toContain("- name: SECRETS_DIR\n              value: /run/secrets/app\n");
    expect(property("env").propertyNames?.not?.enum).toEqual(expect.arrayContaining(["PROVIDER_API_KEY", "WEBHOOK_SECRET", "SECRETS_DIR"]));
  });

  it("can be read by the user of the service through its group alone", () => {
    expect(code).toMatch(/runAsUser: 1000\n\s+runAsGroup: 1000\n\s+fsGroup: 1000\n/);
  });
});

describe("the NetworkPolicy", () => {
  it("limits who comes in and where the service goes, and leaves out the smoke test, which asks from outside", () => {
    expect(incoming).toMatch(/^ {2}policyTypes: \["Ingress", "Egress"\]$/m);
    expect(incoming).toContain("{ key: app.kubernetes.io/component, operator: NotIn, values: [smoke-test] }");
  });

  it("lets the service out to the port of the webhooks, the traces and DNS, and to nothing else", () => {
    expect(new URL(values.env["WEBHOOK_URL"]!).port).toBe(String(values.networkPolicy.egress.paymentsPort));
    expect(values.networkPolicy.egress.traces).toEqual({ namespace: "monitoring", port: 4318 });
    expect(outgoing.match(/^ {4}- to:$/gm)).toHaveLength(3);
    expect(outgoing).toContain(".Values.networkPolicy.paymentsPodLabels");
    expect(outgoing).toContain("kubernetes.io/metadata.name: kube-system");
    expect(outgoing).not.toContain("ipBlock");
  });

  it("is off by default and names monitoring as the namespace that scrapes", () => {
    expect(values.networkPolicy).toMatchObject({ enabled: false, metrics: { namespace: "monitoring" } });
  });

  it("opens the metrics port to that namespace, whatever Pod of it asks", () => {
    const rule = ruleFor("metrics");
    expect(rule).toContain("kubernetes.io/metadata.name: {{ .Values.networkPolicy.metrics.namespace | quote }}");
    expect(rule).not.toContain("podSelector");
    expect(rule).not.toContain("port: http");
  });

  it("keeps the HTTP port to the gateway, payments and the smoke test, in a rule without the metrics port", () => {
    const rule = ruleFor("http");
    expect(rule).toContain(".Values.networkPolicy.gatewayPodLabels");
    expect(rule).toContain(".Values.networkPolicy.paymentsPodLabels");
    expect(rule).toContain("app.kubernetes.io/component: smoke-test");
    expect(rule).not.toContain("port: metrics");
    expect(rule).not.toContain("networkPolicy.metrics");
    expect(rules).toHaveLength(2);
  });
});

describe("values.schema.json", () => {
  it("requires metrics.port, a port number and nothing beside it", () => {
    expect(schema.required).toContain("metrics");
    expect(property("metrics")).toMatchObject({ additionalProperties: false, required: ["port"] });
    expect(property("metrics", "port")).toMatchObject({ minimum: 1, maximum: 65535 });
  });

  it("takes only a namespace name for the namespace that scrapes", () => {
    const pattern = new RegExp(property("networkPolicy", "metrics", "namespace").pattern ?? "$^");
    for (const name of ["monitoring", "prometheus-2", "m"]) expect(pattern.test(name), name).toBe(true);
    for (const name of ["", "Monitoring", "moni_toring", "-monitoring", "monitoring-", "ops/monitoring", "m".repeat(64)]) expect(pattern.test(name), name).toBe(false);
  });

  it("refuses prometheus.io annotations among podAnnotations: they would repeat the chart's own keys", () => {
    const refused = new RegExp(property("podAnnotations").propertyNames?.not?.pattern ?? "$^");
    for (const key of ["prometheus.io/scrape", "prometheus.io/port", "prometheus.io/path"]) expect(refused.test(key), key).toBe(true);
    for (const key of ["checksum/app-env", "example.org/prometheus.io/port", "team.example/owner"]) expect(refused.test(key), key).toBe(false);
  });
});

describe("the runtime key", () => {
  it("is the log level alone, one the service knows, as a text", () => {
    expect(values.runtime).toEqual({ LOG_LEVEL: "info" });
    expect(LOG_LEVELS).toContain((parse(chart("values-dev.yaml")) as Values).runtime.LOG_LEVEL);
    expect(property("runtime")).toMatchObject({ additionalProperties: false, properties: { LOG_LEVEL: { enum: LOG_LEVELS } } });
  });

  it("is never set through env, which would win over the file and hold it for good", () => {
    expect(property("env").propertyNames?.not?.enum).toEqual(expect.arrayContaining(["LOG_LEVEL", "RUNTIME_CONFIG_DIR"]));
    for (const name of ["values.yaml", "values-dev.yaml", "values-prod.yaml"]) expect((parse(chart(name)) as Values).env, name).not.toHaveProperty("LOG_LEVEL");
  });

  it("reaches the service as a file of a mounted directory, whose change restarts no Pod", () => {
    const template = chart("templates/runtime-configmap.yaml");
    expect(template).toContain(`  runtime.json: |\n    {{- toPrettyJson .Values.runtime | nindent 4 }}`);
    expect(configmap).toContain('RUNTIME_CONFIG_DIR: {{ include "payment-provider.runtimeDir" . | quote }}');
    expect(deployment).toContain('- name: runtime\n              mountPath: {{ include "payment-provider.runtimeDir" . }}\n              readOnly: true\n');
    expect(deployment).not.toMatch(/^\s+subPath:/m);
    expect([...deployment.matchAll(/checksum\/.*/g)].join()).not.toContain("runtime");
  });
});

describe("the image", () => {
  it("is pulled by digest when image.digest is set, and by tag when it is empty", () => {
    expect(deployment).toContain('image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}{{ with .Values.image.digest }}@{{ . }}{{ end }}"');
    expect(values.image.digest).toBe("");
  });

  it("takes an empty digest or sha256 with 64 hex digits, nothing else", () => {
    const pattern = new RegExp(property("image", "digest").pattern ?? "$^");
    for (const digest of ["", `sha256:${"0a".repeat(32)}`]) expect(pattern.test(digest), digest).toBe(true);
    for (const digest of ["latest", "sha256:abc", `sha256:${"A".repeat(64)}`, `sha512:${"a".repeat(64)}`, `sha256:${"a".repeat(65)}`]) {
      expect(pattern.test(digest), digest).toBe(false);
    }
  });
});
