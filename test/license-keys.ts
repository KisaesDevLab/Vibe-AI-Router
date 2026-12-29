/** License keys for tests, signed with a key pair made when the tests run. Nothing in src/ can sign one. */
import { generateKeyPairSync, sign } from 'node:crypto';
import type { Shipped } from '../src/license/shipped.js';

const pair = generateKeyPairSync('ed25519');
const stranger = generateKeyPairSync('ed25519');

function signed(prefix: string, payload: object, by = pair): string {
  const text = prefix + Buffer.from(JSON.stringify({ kid: 'kunit', ...payload })).toString('base64url');
  return `${text}.${sign(null, Buffer.from(text), by.privateKey).toString('base64url')}`;
}

export const idOf = (n: number): string => `VMF-TEST-${String(n).padStart(4, '0')}`;

/** Key number `n`: a higher one is newer. Its only line is for another app, as every key's is here. */
export function keyFor(n: number, over: Record<string, unknown> = {}, by: 'us' | 'stranger' = 'us'): string {
  return signed(
    'VMF1.',
    {
      key_id: idOf(n),
      seq: n,
      firm: { id: 'firm_TEST', name: `Example CPA ${n} LLC` },
      issued: '2026-12-20',
      entitlements: [{ product: 'qms', level: 'pro', major: 1, free_majors_until: '2020-01-01' }],
      ...over,
    },
    by === 'us' ? pair : stranger,
  );
}

/** A version that trusts the test signer and has canceled the given keys. */
export function awake(...canceled: number[]): Shipped {
  return {
    keys: { kunit: pair.publicKey.export({ format: 'jwk' }).x! },
    revocations: canceled.length
      ? signed('VMFR1.', { issued: '2026-12-21', seq: 1, key_ids: canceled.map(idOf) })
      : null,
  };
}
