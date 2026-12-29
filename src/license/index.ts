/**
 * "Licensed to <firm name>". A license key is optional in this version: it only shows the firm's name at
 * the foot of the menu, and a key for any Vibe app will do. No feature depends on it: nothing else in the
 * router may import this module or depend on what it says, and what the key covers is never looked at.
 * Keys are checked on this server alone; nothing is sent anywhere.
 */
import { readFile, stat } from 'node:fs/promises';
import type { FastifyBaseLogger } from 'fastify';
import type { Shipped } from './shipped.js';
import {
  verifyKey,
  verifyRevocations,
  type KeyPayload,
  type RevocationList,
  type VerifyReason,
} from './vmf/index.js';

/** Where in `firms.settings` the saved key lives. Never returned by the settings endpoints. */
export const LICENSE_SETTING = 'license_key';
/** A key is under 6 KiB; anything much bigger is not one. */
export const MAX_KEY_TEXT = 16 * 1024;

const NOT_WHOLE = 'This is not a whole license key. Copy all of it and try again.';
/** Why a key cannot be used, in words for the admin who added it. */
export const SAY: Record<VerifyReason, string> = {
  bad_prefix: 'This is not a license key. A key starts with VMF1.',
  bad_format: NOT_WHOLE,
  bad_base64: NOT_WHOLE,
  bad_json: NOT_WHOLE,
  bad_signature: NOT_WHOLE,
  unknown_kid: 'This version does not know who signed this license key. Update the app and try again.',
  bad_field: 'This version cannot read this license key. Update the app and try again.',
  revoked: 'This license key was canceled. Use the newest key you were sent.',
};

export type Checked = { ok: true; payload: KeyPayload } | { ok: false; why: string };

/** Strictly newer: a later issue date, or the same date and a higher sequence number. */
export function newerKey(a: KeyPayload, b: KeyPayload): boolean {
  return a.issued === b.issued ? a.seq > b.seq : a.issued > b.issued;
}

export interface LicenseState {
  /** The key in use: the newest valid one. */
  inUse: { payload: KeyPayload; from: 'saved' | 'file' } | null;
  /** Whether a key is saved in the settings, good or not. */
  saved: boolean;
  /** Why the saved key or the key file cannot be used. */
  problems: string[];
}

/** The text of the mounted key file, or null: missing, not a file, too big and unreadable are all "no key". */
async function readKeyFile(path: string): Promise<string | null> {
  try {
    const s = await stat(path);
    if (!s.isFile() || s.size > MAX_KEY_TEXT) return null;
    return (await readFile(path, 'utf8')).trim() || null;
  } catch {
    return null;
  }
}

export class Licensing {
  private readonly revoked: RevocationList | null = null;

  private constructor(
    private readonly shipped: Shipped,
    private readonly file: string,
    private readonly log: FastifyBaseLogger,
  ) {
    if (!shipped.revocations) return;
    const r = verifyRevocations(shipped.revocations, shipped.keys);
    if (r.ok) this.revoked = r.list;
    else log.error({ reason: r.reason }, 'the list of canceled license keys cannot be used');
  }

  /** Undefined while the version ships no signing key, and when anything here is broken. */
  static open(shipped: Shipped, file: string, log: FastifyBaseLogger): Licensing | undefined {
    if (Object.keys(shipped.keys).length === 0) return undefined;
    try {
      return new Licensing(shipped, file, log);
    } catch (err) {
      log.error({ err }, 'license keys cannot be checked');
      return undefined;
    }
  }

  check(text: string): Checked {
    const r = verifyKey(text, {
      trustedKeys: this.shipped.keys,
      ...(this.revoked ? { revocations: this.revoked } : {}),
    });
    return r.ok ? r : { ok: false, why: SAY[r.reason] };
  }

  /** Read and checked each time, so a changed file, an update or a restored database needs no step. */
  async read(settings: unknown): Promise<LicenseState> {
    const stored = (settings as Record<string, unknown> | null | undefined)?.[LICENSE_SETTING];
    const saved = typeof stored === 'string' ? stored : null;
    const problems: string[] = [];
    let inUse: LicenseState['inUse'] = null;
    if (saved !== null) {
      const c = this.check(saved);
      if (c.ok) inUse = { payload: c.payload, from: 'saved' };
      else problems.push(`The saved key cannot be used. ${c.why}`);
    }
    const mounted = await readKeyFile(this.file);
    if (mounted !== null) {
      const c = this.check(mounted);
      if (!c.ok) problems.push(`The key file on the server cannot be used. ${c.why}`);
      else if (!inUse || newerKey(c.payload, inUse.payload)) inUse = { payload: c.payload, from: 'file' };
    }
    return { inUse, saved: saved !== null, problems };
  }

  /** The firm's name for the foot of the menu, or null. Never throws: signing in must not depend on it. */
  async licensedTo(settings: unknown): Promise<string | null> {
    try {
      return (await this.read(settings)).inUse?.payload.firm.name ?? null;
    } catch (err) {
      this.log.warn({ err }, 'the license key could not be read');
      return null;
    }
  }
}
