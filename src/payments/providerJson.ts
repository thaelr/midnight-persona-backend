import { ProviderError } from "./providers.js";

type JsonRecord = Record<string, unknown>;

/** Preserve top-level number lexemes and reject duplicate keys. JSON.parse alone loses precision. */
export function parseProviderJson(raw: string): { object: JsonRecord; rawFields: Map<string, string> } {
  if (raw.length > 65_536) throw new ProviderError("invalid_provider_payload", "definite_failure", 400);
  let object: unknown;
  try { object = JSON.parse(raw); } catch { throw new ProviderError("invalid_provider_payload", "definite_failure", 400); }
  if (!object || typeof object !== "object" || Array.isArray(object)) throw new ProviderError("invalid_provider_payload", "definite_failure", 400);
  const fields = new Map<string, string>();
  let index = 0;
  const ws = () => { while (/\s/u.test(raw[index] ?? "") && index < raw.length) index++; };
  const stringEnd = () => {
    index++;
    while (index < raw.length) {
      if (raw[index] === "\\") { index += 2; continue; }
      if (raw[index++] === '"') return;
    }
  };
  const skipValue = () => {
    if (raw[index] === '"') { stringEnd(); return; }
    if (raw[index] === "{" || raw[index] === "[") {
      let depth = 0;
      do {
        if (raw[index] === '"') { stringEnd(); continue; }
        if (raw[index] === "{" || raw[index] === "[") depth++;
        if (raw[index] === "}" || raw[index] === "]") depth--;
        index++;
      } while (depth > 0 && index < raw.length);
      return;
    }
    while (index < raw.length && !/[\s,}]/u.test(raw[index]!)) index++;
  };
  ws(); index++; ws();
  while (raw[index] !== "}") {
    const keyStart = index; stringEnd();
    const key = JSON.parse(raw.slice(keyStart, index)) as string;
    if (fields.has(key)) throw new ProviderError("duplicate_provider_field", "definite_failure", 400);
    ws(); index++; ws();
    const valueStart = index; skipValue();
    fields.set(key, raw.slice(valueStart, index));
    ws(); if (raw[index] === "}") break;
    index++; ws();
  }
  return { object: object as JsonRecord, rawFields: fields };
}
