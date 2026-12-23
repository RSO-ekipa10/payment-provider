import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject } from "ajv";
import addFormats from "ajv-formats";
import { parse } from "yaml";

// Parsed YAML: the tests walk it by key.
type Document = Record<string, any>;

export const readContract = (file: string): string => readFileSync(new URL(`../../contracts/${file}`, import.meta.url), "utf8");

export const openapi = parse(readContract("openapi.yaml")) as Document;

const HTTP_METHODS = new Set(["get", "put", "post", "delete", "patch", "head", "options"]);

export interface Operation {
  /** As in the contract, e.g. "/v1/payouts/{id}". */
  path: string;
  /** Upper case. */
  method: string;
  spec: Document;
}

/** Every operation of the contract's paths. */
export const operations = (): Operation[] =>
  Object.entries(openapi["paths"] as Record<string, Document>).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([method]) => HTTP_METHODS.has(method))
      .map(([method, spec]) => ({ path, method: method.toUpperCase(), spec: spec as Document })),
  );

/** Follows a local "$ref" ("#/components/...") one level; anything else comes back as it is. */
export function resolved(node: Document): Document {
  const ref = node["$ref"];
  if (typeof ref !== "string") return node;
  return ref
    .replace(/^#\//, "")
    .split("/")
    .reduce<Document>((at, key) => at?.[key], openapi);
}

/** Every local "$ref" of the contract that points at nothing. */
export const danglingRefs = (): string[] =>
  [...JSON.stringify(openapi).matchAll(/"\$ref":"(#\/[^"]+)"/g)].map((match) => match[1] ?? "").filter((ref) => resolved({ $ref: ref }) === undefined);

/** The documented answer of an operation for a status: the exact code, else its class ("5XX"). */
export function documentedStatus(path: string, method: string, status: number): string | undefined {
  const responses: Document = openapi["paths"][path]?.[method.toLowerCase()]?.responses ?? {};
  return [String(status), `${String(status).charAt(0)}XX`].find((key) => key in responses);
}

// The schemas of OpenAPI 3.1 are JSON Schema 2020-12.
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);

/** What is wrong with a value against a schema of the contract; empty when nothing. */
export function errorsAgainst(schema: Document, value: unknown): string[] {
  const validate = ajv.compile({ components: openapi["components"], ...schema });
  return validate(value) ? [] : (validate.errors ?? []).map((error: ErrorObject) => `${error.instancePath} ${error.message ?? ""}`);
}

/** What is wrong with a body as the JSON answer `status` of `method path`. */
export function responseErrors(path: string, method: string, status: number | string, body: unknown): string[] {
  const declared = openapi["paths"][path]?.[method.toLowerCase()]?.responses?.[String(status)];
  if (!declared) return [`${method} ${path} has no ${status} answer in the contract`];
  const response = resolved(declared);
  const content = response.content?.["application/json"] ?? response.content?.["application/problem+json"];
  if (!content) return [`${method} ${path} ${status} has no JSON body in the contract`];
  return errorsAgainst(content.schema, body);
}

export interface JsonBody {
  /** e.g. "createPayout request" or "createPayout 201". */
  where: string;
  schema: Document;
  /** The values of `example` or `examples`. */
  examples: unknown[];
}

function jsonBodies(where: string, holder: Document = {}): JsonBody[] {
  return Object.entries((resolved(holder)["content"] ?? {}) as Record<string, Document>)
    .filter(([type]) => type.endsWith("json"))
    .map(([, media]) => {
      const named = Object.values((media["examples"] ?? {}) as Record<string, { value: unknown }>).map(({ value }) => value);
      return { where, schema: media["schema"], examples: "example" in media ? [media["example"]] : named };
    });
}

/** The JSON bodies a caller sends, and the one the provider sends to the webhook URL. */
export const requestBodies = (): JsonBody[] => {
  const webhooks = Object.values(openapi["webhooks"] as Record<string, Document>).flatMap((item) => Object.values(item) as Document[]);
  return [...operations().map(({ spec }) => spec), ...webhooks].flatMap((spec) => jsonBodies(`${spec["operationId"]} request`, spec["requestBody"]));
};

/** The JSON bodies of the answers, each with its operation and the status as the contract writes it ("5XX" included). */
export const answerBodies = (): (JsonBody & Operation & { status: string })[] =>
  operations().flatMap((operation) =>
    Object.entries(operation.spec["responses"] as Record<string, Document>).flatMap(([status, response]) =>
      jsonBodies(`${operation.spec["operationId"]} ${status}`, response).map((body) => ({ ...body, ...operation, status })),
    ),
  );

/** What is wrong with a value as the schema `name` of the components, e.g. "WebhookEvent". */
export const schemaErrors = (name: string, value: unknown): string[] => errorsAgainst({ $ref: `#/components/schemas/${name}` }, value);

/** What is wrong with a body as the JSON request body of `method path`. */
export function requestErrors(path: string, method: string, body: unknown): string[] {
  const schema = openapi["paths"][path]?.[method.toLowerCase()]?.requestBody?.content?.["application/json"]?.schema;
  if (!schema) return [`${method} ${path} takes no JSON body in the contract`];
  return errorsAgainst(schema, body);
}
