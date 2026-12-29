/**
 * What this version knows about license keys. THIS is the one place a signing key is added, and it takes
 * a release: no environment variable, setting or file can add one.
 *
 * Empty today, so the feature is asleep: no License section, no "Licensed to", no license endpoints, and
 * the key file is never read (test/license.test.ts asserts it).
 */
export interface Shipped {
  /** Who may sign a license key: its name (`kid`) → raw Ed25519 public key as base64url. */
  keys: Readonly<Record<string, string>>;
  /** The signed list of canceled keys (`VMFR1.…`), or null. */
  revocations: string | null;
}

export const SHIPPED: Shipped = {
  keys: {},
  revocations: null,
};
