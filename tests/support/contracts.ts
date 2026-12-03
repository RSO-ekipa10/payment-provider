import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject } from "ajv";
import addFormats from "ajv-formats";
import { parse } from "yaml";

// Parsed YAML: the tests walk it by key.
type Document = Record<string, any>;

export const readContract = (file: string): string => readFileSync(new URL(`../../contracts/${file}`, import.meta.url), "utf8");

export const openapi = parse(readContract("openapi.yaml")) as Document;

// The schemas of OpenAPI 3.1 are JSON Schema 2020-12.
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);

/** What is wrong with a value against a schema of the contract; empty when nothing. */
function errorsAgainst(schema: Document, value: unknown): string[] {
  const validate = ajv.compile({ components: openapi["components"], ...schema });
  return validate(value) ? [] : (validate.errors ?? []).map((error: ErrorObject) => `${error.instancePath} ${error.message ?? ""}`);
}

/** What is wrong with a body as the JSON answer `status` of `method path`. */
export function responseErrors(path: string, method: string, status: number | string, body: unknown): string[] {
  const declared = openapi["paths"][path]?.[method.toLowerCase()]?.responses?.[String(status)];
  if (!declared) return [`${method} ${path} has no ${status} answer in the contract`];
  const response = declared.$ref ? openapi["components"].responses[String(declared.$ref).split("/").at(-1) ?? ""] : declared;
  const content = response.content?.["application/json"] ?? response.content?.["application/problem+json"];
  if (!content) return [`${method} ${path} ${status} has no JSON body in the contract`];
  return errorsAgainst(content.schema, body);
}

/** What is wrong with a value as the schema `name` of the components, e.g. "WebhookEvent". */
export const schemaErrors = (name: string, value: unknown): string[] => errorsAgainst({ $ref: `#/components/schemas/${name}` }, value);

/** What is wrong with a body as the JSON request body of `method path`. */
export function requestErrors(path: string, method: string, body: unknown): string[] {
  const schema = openapi["paths"][path]?.[method.toLowerCase()]?.requestBody?.content?.["application/json"]?.schema;
  if (!schema) return [`${method} ${path} takes no JSON body in the contract`];
  return errorsAgainst(schema, body);
}
