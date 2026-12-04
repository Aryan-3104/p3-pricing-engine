import { createHash } from "node:crypto";

/**
 * JSON with object keys sorted at every level, so equal values always give the
 * same text whatever order the keys were built in (jsonb doesn't keep the
 * order). Array order is significant and kept.
 */
export function canonicalJson(value) {
  if (typeof value?.toJSON === "function") return canonicalJson(value.toJSON()); // Date, like JSON.stringify
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const sha256 = (value) => createHash("sha256").update(canonicalJson(value)).digest("hex");
