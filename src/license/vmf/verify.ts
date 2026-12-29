/**
 * `verifyKey` and `verifyRevocations`, on `node:crypto` Ed25519.
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import {
  KEY_PREFIX,
  LIST_PREFIX,
  MAX_KEY_SEGMENT,
  MAX_LIST_SEGMENT,
  canonicalList,
  canonicalPayload,
  keyPayloadSchema,
  revocationListSchema,
  strSchema,
  type KeyPayload,
  type RevocationList,
  type VerifyReason,
} from './model.js';

/**
 * The app's trusted signing keys: `kid` → raw 32-byte Ed25519 public key, as bytes or as
 * unpadded base64url. Only own entries count (a `kid` of `constructor` is simply unknown).
 */
export type TrustedKeys =
  ReadonlyMap<string, string | Uint8Array> | Readonly<Record<string, string | Uint8Array>>;

export interface VerifyKeyOptions {
  trustedKeys: TrustedKeys;
  /** A list already checked with `verifyRevocations`. A listed `key_id` gives `revoked`. */
  revocations?: RevocationList;
}

export type VerifyKeyResult = { ok: true; payload: KeyPayload } | { ok: false; reason: VerifyReason };

export type VerifyRevocationsResult =
  { ok: true; list: RevocationList } | { ok: false; reason: Exclude<VerifyReason, 'revoked'> };

type Failure = { ok: false; reason: VerifyReason };
const fail = (reason: VerifyReason): Failure => ({ ok: false, reason });

/** The Ed25519 group order L = 2^252 + 27742317777372353535851937790883648493. */
const ED25519_L = (1n << 252n) + 27742317777372353535851937790883648493n;

const B64URL = /^[A-Za-z0-9_-]*$/;

/**
 * Strict, canonical base64url without padding: only `A–Z a–z 0–9 - _`, and
 * re-encoding the bytes gives the segment back (so no `=`, no length ≡ 1 mod 4 and no
 * non-zero trailing bits). Null on failure.
 */
export function decodeBase64url(segment: string): Uint8Array | null {
  if (!B64URL.test(segment) || segment.length % 4 === 1) return null;
  const bytes = Buffer.from(segment, 'base64url');
  return bytes.toString('base64url') === segment ? bytes : null;
}

const isWs = (c: number) => c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a;

/** Strips leading and trailing space, tab, CR and LF only. */
export function stripAsciiWhitespace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isWs(text.charCodeAt(start))) start++;
  while (end > start && isWs(text.charCodeAt(end - 1))) end--;
  return text.slice(start, end);
}

/** Whether a 64-byte signature's `S` (little-endian, bytes 32–63) is below L. */
export function isCanonicalS(sig: Uint8Array): boolean {
  let s = 0n;
  for (let i = 63; i >= 32; i--) s = (s << 8n) | BigInt(sig[i]!);
  return s < ED25519_L;
}

const publicKeyCache = new Map<string, KeyObject>();

/** Imports a raw 32-byte Ed25519 public key (cached by its base64url form). */
function importPublicKey(kid: string, raw: string | Uint8Array): KeyObject {
  const bytes = typeof raw === 'string' ? decodeBase64url(raw) : raw;
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) {
    throw new TypeError(`trusted key "${kid}" is not a raw 32-byte Ed25519 public key`);
  }
  const x = Buffer.from(bytes).toString('base64url');
  let key = publicKeyCache.get(x);
  if (!key) {
    try {
      key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
    } catch {
      throw new TypeError(`trusted key "${kid}" is not a valid Ed25519 public key`);
    }
    publicKeyCache.set(x, key);
  }
  return key;
}

/** The trusted key for `kid`, or null. */
export function lookupTrusted(trusted: TrustedKeys, kid: string): KeyObject | null {
  let raw: string | Uint8Array | undefined;
  if (trusted instanceof Map) {
    raw = (trusted as ReadonlyMap<string, string | Uint8Array>).get(kid);
  } else if (Object.hasOwn(trusted, kid)) {
    raw = (trusted as Readonly<Record<string, string | Uint8Array>>)[kid];
  }
  return raw === undefined ? null : importPublicKey(kid, raw);
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The steps shared by keys and lists, in the order that decides the reason. Returns the payload object. */
function openSigned(
  text: unknown,
  prefix: string,
  maxSegment: number,
  trusted: TrustedKeys,
): { ok: true; obj: Record<string, unknown> } | Failure {
  // 1–2. Whitespace, prefix.
  if (typeof text !== 'string') return fail('bad_prefix');
  const stripped = stripAsciiWhitespace(text);
  if (!stripped.startsWith(prefix)) return fail('bad_prefix');
  // 3. Exactly two non-empty parts.
  const parts = stripped.slice(prefix.length).split('.');
  if (parts.length !== 2) return fail('bad_format');
  const [payloadSeg, sigSeg] = parts as [string, string];
  if (payloadSeg === '' || sigSeg === '') return fail('bad_format');
  // 4. Size, in bytes of the UTF-8 text.
  if (Buffer.byteLength(payloadSeg, 'utf8') > maxSegment) return fail('bad_format');
  // 5. base64url.
  const payloadBytes = decodeBase64url(payloadSeg);
  const sig = decodeBase64url(sigSeg);
  if (!payloadBytes || !sig) return fail('bad_base64');
  // 6. UTF-8 JSON object (a BOM is not JSON whitespace).
  let obj: unknown;
  try {
    obj = JSON.parse(utf8.decode(payloadBytes));
  } catch {
    return fail('bad_json');
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return fail('bad_json');
  const record = obj as Record<string, unknown>;
  // 7. kid.
  const kid = strSchema.safeParse(record['kid']);
  if (!kid.success) return fail('bad_field');
  const key = lookupTrusted(trusted, kid.data);
  if (!key) return fail('unknown_kid');
  // 8. Signature over prefix + payload segment; S must be canonical (S < L).
  if (sig.length !== 64 || !isCanonicalS(sig)) return fail('bad_signature');
  let good: boolean;
  try {
    good = verify(null, Buffer.from(prefix + payloadSeg, 'utf8'), key, sig);
  } catch {
    good = false;
  }
  if (!good) return fail('bad_signature');
  return { ok: true, obj: record };
}

/**
 * Verifies a `VMF1` key. Never throws for bad key text; throws a `TypeError`
 * only when the trusted key named by the key's `kid` is malformed (a configuration error).
 * The first check that fails is the reason.
 */
export function verifyKey(text: string, opts: VerifyKeyOptions): VerifyKeyResult {
  const opened = openSigned(text, KEY_PREFIX, MAX_KEY_SEGMENT, opts.trustedKeys);
  if (!opened.ok) return opened;
  // 9. Fields.
  const parsed = keyPayloadSchema.safeParse(opened.obj);
  if (!parsed.success) return fail('bad_field');
  const payload = canonicalPayload(parsed.data);
  // 10. Revocation.
  if (opts.revocations?.key_ids.includes(payload.key_id)) return fail('revoked');
  return { ok: true, payload };
}

/** Verifies a signed `VMFR1` revocation list. A list signed by any trusted `kid` is accepted. */
export function verifyRevocations(text: string, trustedKeys: TrustedKeys): VerifyRevocationsResult {
  const opened = openSigned(text, LIST_PREFIX, MAX_LIST_SEGMENT, trustedKeys);
  if (!opened.ok) return opened as VerifyRevocationsResult;
  const parsed = revocationListSchema.safeParse(opened.obj);
  if (!parsed.success) return { ok: false, reason: 'bad_field' };
  return { ok: true, list: canonicalList(parsed.data) };
}
