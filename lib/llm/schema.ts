import { z } from "zod";

type JsonObject = Record<string, unknown>;

/**
 * Zod → JSON Schema for the OpenAI-style APIs. Strict mode (constrained decoding)
 * requires every object to be closed and every property to be required; our
 * schemas express optionality with `nullable`, so this holds after a small walk.
 */
export function toStrictJsonSchema(schema: z.ZodType): JsonObject {
  const json = z.toJSONSchema(schema, { target: "draft-7", unrepresentable: "any" }) as JsonObject;
  delete json.$schema;
  tighten(json);
  return json;
}

function tighten(node: unknown): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach(tighten);
    return;
  }
  const obj = node as JsonObject;
  if (obj.type === "object" && obj.properties && typeof obj.properties === "object") {
    obj.additionalProperties = false;
    obj.required = Object.keys(obj.properties as JsonObject);
  }
  for (const value of Object.values(obj)) tighten(value);
}
