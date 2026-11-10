import type OpenAI from 'openai';

/** Request controls forwarded to the official client's transport. */
export type RequestOptions = Omit<OpenAI.RequestOptions, 'headers'> & {
  headers?: Headers | Record<string, string | null | undefined>;
};

/** Merge extension headers while preserving explicit header removal. */
export function buildHeaders(parts: Array<RequestOptions['headers']>): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const part of parts) {
    if (part === undefined) continue;
    const entries = part instanceof Headers ? part.entries() : Object.entries(part);
    for (const [name, value] of entries) {
      if (value !== undefined) result[name.toLowerCase()] = value;
    }
  }
  return result;
}

/** Encode one resource ID per interpolation; reject URL dot-segment normalization. */
export function path(strings: TemplateStringsArray, ...values: Array<string | number>): string {
  return strings.reduce((result, literal, index) => {
    if (index === values.length) return result + literal;
    const value = values[index];
    if (value === undefined || value === '' || value === '.' || value === '..') throw new Error('Invalid resource path parameter');
    return result + literal + encodeURIComponent(String(value));
  }, '');
}

/**
 * The Idempotency-Key of one creating call. A caller's key is used as given. Without one, a key is
 * generated here, once, before the request is built, so the transport's own retries of that call
 * repeat the same key with the same body and cannot create a second resource.
 * A generated key protects that single call only. It is not idempotency across calls or
 * processes: for crash-safe retry, derive the key from a stored product record and pass it in.
 */
export function creationKey(given: string | undefined): string {
  return given === undefined ? `rbk_${globalThis.crypto.randomUUID()}` : given;
}
