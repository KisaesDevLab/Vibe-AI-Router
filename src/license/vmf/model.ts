/**
 * VMF1 payload and revocation list shapes, and their zod schemas.
 *
 * Data shapes use the key's own snake_case JSON names throughout: a verified payload is
 * the key's own JSON with unknown fields and ignored lines dropped.
 */
import { z } from 'zod/v4';
import { isDate } from './date.js';

/** Key prefix. */
export const KEY_PREFIX = 'VMF1.';
/** Revocation list prefix. */
export const LIST_PREFIX = 'VMFR1.';
/** Longest key payload segment in bytes: 4095 decoded bytes. */
export const MAX_KEY_SEGMENT = 5460;
/** Longest revocation list payload segment in bytes: 1 MiB decoded. */
export const MAX_LIST_SEGMENT = 1_398_102;
/** Largest decoded key payload, in bytes ("under 4 KiB"). */
export const MAX_KEY_PAYLOAD_BYTES = 4095;
/** Largest decoded revocation list payload, in bytes (1 MiB). */
export const MAX_LIST_PAYLOAD_BYTES = 1_048_576;
/** Largest integer a payload may carry (2^53 − 1). */
export const MAX_INT = Number.MAX_SAFE_INTEGER;

/** Licensed products. Lines naming any other product are ignored. */
export const PRODUCTS = [
  'mybooks',
  'trialbalance',
  'practice',
  'portal',
  'clientledger',
  'clientledger_tb',
  'qms',
] as const;
export type Product = (typeof PRODUCTS)[number];

/** Products sold flat per firm: their lines never carry `seats`. */
export const SEATLESS_PRODUCTS = ['portal', 'qms'] as const satisfies readonly Product[];

/** Paid levels. */
export const LEVELS = ['pro', 'developer'] as const;
export type Level = (typeof LEVELS)[number];

/** Reason codes, in check order. */
export const REASONS = [
  'bad_prefix',
  'bad_format',
  'bad_base64',
  'bad_json',
  'unknown_kid',
  'bad_signature',
  'bad_field',
  'revoked',
] as const;
export type VerifyReason = (typeof REASONS)[number];

/** `VMF-XXXX-XXXX`, Crockford base32 upper case without I L O U. */
export const KEY_ID_PATTERN = /^VMF-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

export function isProduct(v: unknown): v is Product {
  return (PRODUCTS as readonly unknown[]).includes(v);
}

export function isLevel(v: unknown): v is Level {
  return (LEVELS as readonly unknown[]).includes(v);
}

/** Whether `pro` lines for `product` carry `seats` (every product not in `SEATLESS_PRODUCTS`). */
export function isSeatCounted(product: Product): boolean {
  return !(SEATLESS_PRODUCTS as readonly Product[]).includes(product);
}

/** One product's entitlement line. */
export interface Line {
  product: Product;
  level: Level;
  /** Present on seat-counted `pro` lines only. */
  seats?: number;
  /** The highest major version bought. */
  major: number;
  /** New majors released on or before this date (`YYYY-MM-DD`) are covered. */
  free_majors_until: string;
}

/** A verified key payload. */
export interface KeyPayload {
  kid: string;
  key_id: string;
  seq: number;
  firm: { id: string; name: string };
  /** `YYYY-MM-DD`, UTC. */
  issued: string;
  /** Known lines, in key order. */
  entitlements: Line[];
}

/** A verified revocation list. */
export interface RevocationList {
  kid: string;
  issued: string;
  seq: number;
  key_ids: string[];
}

// ---- zod schemas ----------------------------------------------------------------------------

/** A whole JSON number in `[min, 2^53 − 1]`. `-0` becomes `0`. */
export const intSchema = (min: number) =>
  z
    .number()
    .refine((n) => Number.isInteger(n) && n >= min && n <= MAX_INT)
    .transform((n) => (Object.is(n, -0) ? 0 : n));

/** A date: `YYYY-MM-DD`, a real day in years 0001–9999. */
export const dateSchema = z.string().refine(isDate);

/** A non-empty string. */
export const strSchema = z.string().min(1);

export const keyIdSchema = z.string().regex(KEY_ID_PATTERN);

const lineHead = z.looseObject({ product: z.string(), level: z.string() });
const lineBody = z.object({ major: intSchema(1), free_majors_until: dateSchema });
const seatsSchema = intSchema(1);

/**
 * One raw line: `null` when ignored (unknown product or level), the line when known, or
 * `undefined` when it breaks a rule. Unknown fields are ignored; `seats` is "present" when it
 * is an own property, even if `null`.
 */
function parseLine(raw: unknown): Line | null | undefined {
  const head = lineHead.safeParse(raw);
  if (!head.success) return undefined;
  const { product, level } = head.data;
  if (!isProduct(product) || !isLevel(level)) return null;
  const obj = raw as Record<string, unknown>;
  const body = lineBody.safeParse(obj);
  if (!body.success) return undefined;
  let seats: number | undefined;
  if (level === 'pro' && isSeatCounted(product)) {
    const parsed = seatsSchema.safeParse(obj['seats']);
    if (!parsed.success) return undefined;
    seats = parsed.data;
  } else if (Object.hasOwn(obj, 'seats')) {
    return undefined;
  }
  return {
    product,
    level,
    ...(seats !== undefined ? { seats } : {}),
    major: body.data.major,
    free_majors_until: body.data.free_majors_until,
  };
}

/** The `entitlements` array: known lines in key order, at most one per product. */
const entitlementsSchema = z.array(z.unknown()).transform((raws, ctx) => {
  const lines: Line[] = [];
  for (const [i, raw] of raws.entries()) {
    const line = parseLine(raw);
    if (line === null) continue;
    if (line === undefined) {
      ctx.addIssue({ code: 'custom', path: [i], message: 'bad line' });
      return z.NEVER;
    }
    if (lines.some((l) => l.product === line.product)) {
      ctx.addIssue({ code: 'custom', path: [i], message: 'second line for one product' });
      return z.NEVER;
    }
    lines.push(line);
  }
  return lines;
});

/**
 * The key payload schema: known fields strict, unknown fields (at every level)
 * dropped, lines with an unknown product or level dropped. Parsing gives the payload.
 */
export const keyPayloadSchema = z.object({
  kid: strSchema,
  key_id: keyIdSchema,
  seq: intSchema(0),
  firm: z.object({ id: strSchema, name: strSchema }),
  issued: dateSchema,
  entitlements: entitlementsSchema,
});

/** The revocation list schema. Unknown fields are dropped. */
export const revocationListSchema = z.object({
  kid: strSchema,
  issued: dateSchema,
  seq: intSchema(0),
  key_ids: z.array(keyIdSchema),
});

/** The payload in a fixed field order (`seats` only when present). */
export function canonicalPayload(p: KeyPayload): KeyPayload {
  return {
    kid: p.kid,
    key_id: p.key_id,
    seq: p.seq,
    firm: { id: p.firm.id, name: p.firm.name },
    issued: p.issued,
    entitlements: p.entitlements.map((l) => ({
      product: l.product,
      level: l.level,
      ...(l.seats !== undefined ? { seats: l.seats } : {}),
      major: l.major,
      free_majors_until: l.free_majors_until,
    })),
  };
}

/** The list in a fixed field order. */
export function canonicalList(l: RevocationList): RevocationList {
  return { kid: l.kid, issued: l.issued, seq: l.seq, key_ids: [...l.key_ids] };
}
