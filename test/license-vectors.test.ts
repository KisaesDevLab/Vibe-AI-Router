/**
 * The copied key checker gives the same answer as the original for every shared vector, and what this
 * version ships is fit to ship.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { newerKey } from '../src/license/index.js';
import { SHIPPED } from '../src/license/shipped.js';
import { verifyKey, verifyRevocations, type KeyPayload } from '../src/license/vmf/index.js';
import { decodeBase64url } from '../src/license/vmf/verify.js';

const DIR = join(import.meta.dirname, 'license-vectors');
const files = readdirSync(DIR).sort();

interface Vector {
  name: string;
  kind: string;
  trusted_keys: Record<string, string>;
  input: { key?: string; revocations?: string; list?: string; a?: string; b?: string };
  expected: { ok?: boolean; reason?: string; payload?: unknown; list?: unknown; newer?: boolean };
}
const load = (file: string): Vector => JSON.parse(readFileSync(join(DIR, file), 'utf8')) as Vector;

function payloadOf(key: string, trustedKeys: Record<string, string>): KeyPayload {
  const r = verifyKey(key, { trustedKeys });
  if (!r.ok) throw new Error(r.reason);
  return r.payload;
}

describe('license key vectors', () => {
  it('has every key, list and newer vector', () => {
    const count = (p: string): number => files.filter((f) => f.startsWith(p)).length;
    expect([count('key-'), count('list-'), count('newer-'), files.length]).toEqual([69, 11, 5, 85]);
  });

  it.each(files)('%s', (file) => {
    const { name, kind, input, trusted_keys: trustedKeys, expected } = load(file);
    expect(`${name}.json`).toBe(file);
    if (kind === 'key') {
      const list = input.revocations ? verifyRevocations(input.revocations, trustedKeys) : null;
      if (list && !list.ok) throw new Error(list.reason);
      const r = verifyKey(input.key!, { trustedKeys, ...(list ? { revocations: list.list } : {}) });
      // what a key's lines allow is of no use here, so `line` and `pro_allowed` are left out
      const { ok, reason, payload } = expected;
      expect(r).toStrictEqual(ok ? { ok, payload } : { ok, reason });
    } else if (kind === 'revocations') {
      expect(verifyRevocations(input.list!, trustedKeys)).toStrictEqual(expected);
    } else if (kind === 'newer_key') {
      const newer = newerKey(payloadOf(input.a!, trustedKeys), payloadOf(input.b!, trustedKeys));
      expect({ newer }).toStrictEqual(expected);
    } else {
      throw new Error(`unknown kind ${kind}`);
    }
  });
});

describe('what this version ships', () => {
  const root = join(import.meta.dirname, '..');
  const read = (dir: string): [string, string][] =>
    readdirSync(join(root, dir), { withFileTypes: true, recursive: true })
      .filter((e) => e.isFile() && /\.tsx?$/.test(e.name))
      .map((e) => join(e.parentPath, e.name))
      .map((path) => [path, readFileSync(path, 'utf8')]);

  it('trusts no test key, and only keys that work', () => {
    const test = new Set(files.flatMap((f) => Object.entries(load(f).trusted_keys).flat()));
    expect(test.has('ktest')).toBe(true);
    for (const [kid, key] of Object.entries(SHIPPED.keys)) {
      expect([kid, test.has(kid), test.has(key)]).toEqual([kid, false, false]);
      expect(decodeBase64url(key), kid).toHaveLength(32);
    }
    if (SHIPPED.revocations) expect(verifyRevocations(SHIPPED.revocations, SHIPPED.keys).ok).toBe(true);
  });

  it('can take a signing key from nowhere but shipped.ts', () => {
    for (const [path, text] of read('src/license'))
      expect([path, /process\.env/.test(text)]).toEqual([path, false]);
    for (const [path, text] of read('src/server')) {
      expect([path, text.includes('licenseShipped')]).toEqual([path, false]);
    }
  });

  it('nothing outside the admin API uses the license module', () => {
    const users = read('src')
      .filter(([path, text]) => !/[\\/]license[\\/]/.test(path) && /from '[^']*license[^']*'/.test(text))
      .map(([path]) => path.replace(/^.*[\\/]src[\\/]/, '').replaceAll('\\', '/'));
    expect(users.sort()).toEqual(['admin-api/license.ts', 'admin-api/routes.ts']);
  });
});
