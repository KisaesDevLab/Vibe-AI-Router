/**
 * "Licensed to": asleep while the version ships no signing key (nothing differs for anyone), and once
 * awake a valid key shows the firm's name and does nothing else.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { buildApp } from '../src/server/app.js';
import { loadEnv } from '../src/config/env.js';
import { createDb, type DbHandle } from '../src/db/client.js';
import { PolicyEngine } from '../src/policy/engine.js';
import { NoopLedger } from '../src/gateway/pipeline.js';
import { StubAdapter } from '../src/gateway/stub-adapter.js';
import { createLogger } from '../src/lib/logger.js';
import { SessionStore } from '../src/admin-api/session.js';
import { hashPassword } from '../src/lib/password.js';
import { Licensing, SAY } from '../src/license/index.js';
import { SHIPPED, type Shipped } from '../src/license/shipped.js';
import { queryAudit, writeAudit } from '../src/protect/audit.js';
import { auditLog, firms, users } from '../db/schema.js';
import { resetDb } from './helpers.js';
import { awake, idOf, keyFor } from './license-keys.js';
import { DEMO } from '../db/seed.js';

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof fsp>();
  return { ...real, stat: vi.fn(real.stat), readFile: vi.fn(real.readFile) };
});

const dir = mkdtempSync(join(tmpdir(), 'router-license-'));
const file = join(dir, 'license.vmf');
const silent = createLogger('silent', false);
afterEach(() => rmSync(file, { recursive: true, force: true }));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('reading a key', () => {
  const nameOf = async (shipped: Shipped, saved?: unknown): Promise<string | null | undefined> =>
    Licensing.open(shipped, file, silent)?.licensedTo(saved === undefined ? {} : { license_key: saved });

  it('is asleep in this version', () => {
    expect(SHIPPED).toEqual({ keys: {}, revocations: null });
    expect(Licensing.open(SHIPPED, file, silent)).toBeUndefined();
  });

  it('shows the name for any valid key, whatever it covers', async () => {
    expect(await nameOf(awake(), keyFor(1))).toBe('Example CPA 1 LLC');
    expect(await nameOf(awake(), keyFor(1, { entitlements: [] }))).toBe('Example CPA 1 LLC');
    const unknown = [{ product: 'something-new', level: 'gold' }];
    expect(await nameOf(awake(), keyFor(1, { entitlements: unknown }))).toBe('Example CPA 1 LLC');
  });

  it('a missing, broken, foreign or canceled key is no name, never an error', async () => {
    expect(await nameOf(awake())).toBeNull();
    for (const bad of ['', 'nonsense', 42, null, keyFor(1).slice(0, -9), keyFor(1, {}, 'stranger')]) {
      expect(await nameOf(awake(), bad)).toBeNull();
    }
    expect(await nameOf(awake(1), keyFor(1))).toBeNull();
    expect(await nameOf(awake(1), keyFor(2))).toBe('Example CPA 2 LLC');
  });

  it('takes the newest valid key of the saved one and the file, and rereads the file', async () => {
    writeFileSync(file, `\r\n${keyFor(3)}\n`);
    expect(await nameOf(awake())).toBe('Example CPA 3 LLC');
    expect(await nameOf(awake(), keyFor(2))).toBe('Example CPA 3 LLC');
    expect(await nameOf(awake(), keyFor(4))).toBe('Example CPA 4 LLC');
    expect(await nameOf(awake(3), keyFor(2))).toBe('Example CPA 2 LLC'); // newest, but canceled
    // a later issue date beats a higher number
    expect(await nameOf(awake(), keyFor(1, { issued: '2027-01-05' }))).toBe('Example CPA 1 LLC');
    writeFileSync(file, keyFor(5));
    expect(await nameOf(awake(), keyFor(4))).toBe('Example CPA 5 LLC');
    writeFileSync(file, 'x'.repeat(20_000));
    expect(await nameOf(awake(), keyFor(4))).toBe('Example CPA 4 LLC');
  });

  it('a folder in place of the file, or no path at all, is no key', async () => {
    expect(await Licensing.open(awake(), dir, silent)!.licensedTo({})).toBeNull();
    expect(await Licensing.open(awake(), '', silent)!.licensedTo({})).toBeNull();
  });

  it('a list of canceled keys that cannot be read is left out; a broken signing key is caught', async () => {
    expect(await nameOf({ ...awake(), revocations: 'VMFR1.x.y' }, keyFor(1))).toBe('Example CPA 1 LLC');
    expect(await nameOf({ keys: { kunit: 'short' }, revocations: null }, keyFor(1))).toBeNull();
    expect(
      Licensing.open({ keys: { kunit: 'short' }, revocations: 'VMFR1.e30.AA' }, file, silent),
    ).toBeDefined();
  });

  it('the path has a default, and an empty one does not stop the router', () => {
    const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/db' };
    expect(loadEnv(base).VIBE_LICENSE_FILE).toBe('/run/vibe/license.vmf');
    expect(loadEnv({ ...base, VIBE_LICENSE_FILE: '' }).VIBE_LICENSE_FILE).toBe('');
  });
});

const url = process.env['VIBE_ROUTER_TEST_DATABASE_URL'];

describe.skipIf(!url)('license in the admin API', () => {
  let handle: DbHandle;
  let firmId: string;
  let logs = '';
  const apps: FastifyInstance[] = [];

  const build = (licenseShipped?: Shipped, role: 'both' | 'gateway' = 'both'): FastifyInstance => {
    const log = createLogger(
      'debug',
      false,
      new Writable({ write: (c: Buffer, _e, cb) => ((logs += c.toString()), cb()) }),
    );
    const app = buildApp({
      env: loadEnv({
        DATABASE_URL: url as string,
        NODE_ENV: 'test',
        VIBE_LICENSE_FILE: file,
        ROUTER_ROLE: role,
      }),
      gateway: {
        deps: {
          db: handle.db,
          adapters: { forKind: () => new StubAdapter() },
          ledger: new NoopLedger(),
          log,
          engine: new PolicyEngine(handle.db),
          audit: (entry) => void writeAudit(handle.db, entry),
        },
      },
      adminApi: {
        sessions: new SessionStore('license-test-secret'),
        secureCookies: false,
        adapterFor: () => undefined,
        ...(licenseShipped ? { licenseShipped } : {}),
      },
    });
    // NODE_ENV=test silences the app's own logger, so the requests log to the one above
    app.addHook('onRequest', (req, _reply, done) => {
      req.log = log.child({ reqId: req.id });
      done();
    });
    apps.push(app);
    return app;
  };

  interface Answer {
    status: number;
    body: Record<string, unknown>;
    text: string;
  }
  type Call = (
    method: 'GET' | 'PUT' | 'DELETE',
    path: string,
    payload?: object,
    headers?: object,
  ) => Promise<Answer>;

  const signIn = async (
    app: FastifyInstance,
    email: string = DEMO.adminEmail,
    password: string = DEMO.adminPassword,
  ): Promise<Call> => {
    const res = await app.inject({
      method: 'POST',
      url: '/admin-api/auth/login',
      payload: { email, password },
    });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    return async (method, path, payload, headers = { 'x-vibe-admin': '1' }) => {
      const r = await app.inject({
        method,
        url: `/admin-api/${path}`,
        headers: { cookie, ...headers },
        ...(payload ? { payload } : {}),
      });
      return { status: r.statusCode, body: r.json(), text: r.body };
    };
  };
  const errorOf = (a: Answer): string => (a.body['error'] as { message: string }).message;
  const storedSettings = async (): Promise<Record<string, unknown>> =>
    (await handle.db.query.firms.findFirst({ where: eq(firms.id, firmId) }))!.settings as Record<
      string,
      unknown
    >;

  beforeAll(async () => {
    await resetDb(url as string);
    handle = createDb(url as string, 3);
    firmId = (await handle.db.query.firms.findFirst())!.id;
    await handle.db.insert(users).values({
      firmId,
      role: 'staff',
      email: 'staff@demo.firm',
      passwordHash: await hashPassword('staff-password-123'),
    });
  });
  beforeEach(async () => {
    logs = '';
    await handle.db
      .update(firms)
      .set({ settings: { scrubber_mode: 'redact' } })
      .where(eq(firms.id, firmId));
  });
  afterAll(async () => {
    for (const a of apps) await a.close();
    await handle?.close();
  });

  it('asleep: every answer is what it was, and the file is not touched', async () => {
    writeFileSync(file, keyFor(1));
    await handle.db
      .update(firms)
      .set({ settings: { scrubber_mode: 'redact', license_key: keyFor(2) } })
      .where(eq(firms.id, firmId));
    vi.mocked(fsp.stat).mockClear();
    vi.mocked(fsp.readFile).mockClear();
    const app = build();
    const call = await signIn(app);
    const firm = (await handle.db.query.firms.findFirst())!.name;
    expect((await call('GET', 'auth/me')).body).toStrictEqual({
      email: DEMO.adminEmail,
      role: 'admin',
      firm,
    });
    expect((await call('GET', 'settings')).body).toStrictEqual({
      name: firm,
      settings: { scrubber_mode: 'redact' },
    });
    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const [a, b] = [await call(method, 'license'), await call(method, 'no-such-page')];
      expect([a.status, a.text.replaceAll('license', 'no-such-page')]).toEqual([404, b.text]);
    }
    expect(vi.mocked(fsp.stat)).not.toHaveBeenCalled();
    expect(vi.mocked(fsp.readFile)).not.toHaveBeenCalled();
  });

  it('an admin saves a key, everyone who signs in sees the name, and removing it takes the name away', async () => {
    const app = build(awake());
    const call = await signIn(app);
    const staff = await signIn(app, 'staff@demo.firm', 'staff-password-123');
    expect((await staff('GET', 'auth/me')).body).toMatchObject({ licensedTo: null });
    expect((await call('GET', 'license')).body).toEqual({
      firmName: null,
      keyId: null,
      from: null,
      saved: false,
      problems: [],
    });

    const put = await call('PUT', 'license', { key: `  ${keyFor(1)}\n` });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({
      firmName: 'Example CPA 1 LLC',
      keyId: idOf(1),
      from: 'saved',
      saved: true,
      problems: [],
    });
    expect((await staff('GET', 'auth/me')).body).toMatchObject({ licensedTo: 'Example CPA 1 LLC' });
    expect(await storedSettings()).toEqual({ scrubber_mode: 'redact', license_key: keyFor(1) });

    // the key survives a settings save, and neither answer gives it back
    const get = await call('GET', 'settings');
    const save = await call('PUT', 'settings', { scrubber_mode: 'warn' });
    expect([get.status, save.status]).toEqual([200, 200]);
    expect(get.text + save.text + put.text).not.toContain('VMF1.');
    expect(await storedSettings()).toEqual({ scrubber_mode: 'warn', license_key: keyFor(1) });

    expect((await call('DELETE', 'license')).body).toMatchObject({ firmName: null, saved: false });
    expect(await storedSettings()).toEqual({ scrubber_mode: 'warn' });
    expect((await staff('GET', 'auth/me')).body).toMatchObject({ licensedTo: null });
    expect((await call('DELETE', 'license')).status).toBe(200); // nothing to remove is fine
  });

  it('writes the key id to the audit trail, and the key text nowhere', async () => {
    const call = await signIn(build(awake()));
    const before = (await handle.db.select().from(auditLog)).length;
    const key = keyFor(7);
    await call('PUT', 'license', { key });
    await call('DELETE', 'license');
    await vi.waitFor(async () => {
      expect((await handle.db.select().from(auditLog)).length).toBe(before + 2);
    });
    const rows = await queryAudit(handle.db, { firmId, limit: 2 });
    expect(rows.map((r) => r.detail).reverse()).toEqual([
      { entity: 'license', entityId: firmId, action: 'update', after: { key_id: idOf(7) } },
      { entity: 'license', entityId: firmId, action: 'delete', after: { key_id: idOf(7) } },
    ]);
    expect(JSON.stringify(rows) + logs).not.toContain(key.slice(0, 40));
  });

  it('a save that the database refuses logs no key: not the new one, not the one before', async () => {
    const call = await signIn(build(awake()));
    const [first, second] = [keyFor(1), keyFor(2)];
    await call('PUT', 'license', { key: first });
    await handle.db.execute(
      sql.raw(`CREATE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'refused %', NEW::text USING ERRCODE = '23514'; END $$`),
    );
    await handle.db.execute(
      sql.raw('CREATE TRIGGER refuse BEFORE UPDATE ON firms FOR EACH ROW EXECUTE FUNCTION refuse_write()'),
    );
    try {
      const answers = [
        await call('PUT', 'license', { key: second }),
        await call('PUT', 'settings', { scrubber_mode: 'warn' }),
        await call('DELETE', 'license'),
      ];
      expect(answers.map((a) => a.status)).toEqual([500, 500, 500]);
      expect(logs.match(/23514/g)?.length).toBeGreaterThanOrEqual(3);
      const said = logs + answers.map((a) => a.text).join('');
      for (const key of [first, second]) expect(said).not.toContain(key.slice(5, 45));
      expect(said).not.toContain('VMF1.');
    } finally {
      await handle.db.execute(sql.raw('DROP FUNCTION refuse_write() CASCADE'));
    }
  });

  it('refuses a bad, canceled or older key in plain words and keeps the one it has', async () => {
    const call = await signIn(build(awake(9)));
    await call('PUT', 'license', { key: keyFor(5) });
    const refused = async (key: string): Promise<string> => {
      const a = await call('PUT', 'license', { key });
      expect(a.status).toBe(400);
      return errorOf(a);
    };
    expect(await refused('hello')).toBe(SAY.bad_prefix);
    expect(await refused(keyFor(6).slice(0, -5))).toBe(SAY.bad_signature);
    expect(await refused(keyFor(6, {}, 'stranger'))).toBe(SAY.bad_signature);
    expect(await refused(keyFor(6, { kid: 'someone' }))).toBe(SAY.unknown_kid);
    expect(await refused(keyFor(9))).toBe(SAY.revoked);
    expect(await refused(keyFor(4))).toContain(`not newer than the one in use (${idOf(5)})`);
    expect((await call('PUT', 'license', { key: keyFor(5) })).status).toBe(200); // the same one again
    writeFileSync(file, keyFor(8));
    expect(await refused(keyFor(7))).toContain(`key file on the server (${idOf(8)})`);
    expect(await storedSettings()).toMatchObject({ license_key: keyFor(5) });
    expect((await call('GET', 'license')).body).toMatchObject({ keyId: idOf(8), from: 'file', saved: true });
  });

  it('a key canceled later loses the name; the section says why and lets it be removed', async () => {
    await (
      await signIn(build(awake()))
    )('PUT', 'license', { key: keyFor(1) });
    writeFileSync(file, 'not a key');
    const call = await signIn(build(awake(1)));
    expect((await call('GET', 'auth/me')).body).toMatchObject({ licensedTo: null });
    const { body } = await call('GET', 'license');
    expect(body).toEqual({
      firmName: null,
      keyId: null,
      from: null,
      saved: true,
      problems: [
        `The saved key cannot be used. ${SAY.revoked}`,
        `The key file on the server cannot be used. ${SAY.bad_prefix}`,
      ],
    });
    expect((await call('DELETE', 'license')).body).toMatchObject({ saved: false });
  });

  it('only a signed-in admin, with the console header and a strict body', async () => {
    const app = build(awake());
    const call = await signIn(app);
    const staff = await signIn(app, 'staff@demo.firm', 'staff-password-123');
    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const body = method === 'PUT' ? { key: keyFor(1) } : undefined;
      expect((await staff(method, 'license', body)).status).toBe(401);
      const anon = await app.inject({ method, url: '/admin-api/license', headers: { 'x-vibe-admin': '1' } });
      expect(anon.statusCode).toBe(401);
      if (method !== 'GET') expect((await call(method, 'license', body, {})).status).toBe(403);
    }
    for (const body of [
      {},
      { key: 5 },
      { key: '' },
      { key: keyFor(1), extra: 1 },
      { key: 'x'.repeat(16_385) },
    ]) {
      expect((await call('PUT', 'license', body)).status).toBe(400);
    }
    expect(await storedSettings()).toEqual({ scrubber_mode: 'redact' });
  });

  it('the name is in no public answer, and a gateway-only process has none of it', async () => {
    writeFileSync(file, keyFor(1));
    const app = build(awake());
    for (const path of [
      '/healthz',
      '/version',
      '/role',
      '/admin-api/auth/me',
      '/admin-api/license',
      '/v1/models',
    ]) {
      expect((await app.inject({ method: 'GET', url: path })).body).not.toContain('Example CPA');
    }
    const login = await app.inject({
      method: 'POST',
      url: '/admin-api/auth/login',
      payload: { email: DEMO.adminEmail, password: 'wrong' },
    });
    expect(login.body).not.toContain('Example CPA');
    const gateway = build(awake(), 'gateway');
    expect((await gateway.inject({ method: 'GET', url: '/admin-api/license' })).statusCode).toBe(404);
  });

  it('a failure in the license module never stops anyone from signing in', async () => {
    const call = await signIn(build(awake()));
    const spy = vi.spyOn(Licensing.prototype, 'read').mockRejectedValue(new Error('boom'));
    try {
      const me = await call('GET', 'auth/me');
      expect([me.status, me.body['licensedTo']]).toEqual([200, null]);
      expect((await call('GET', 'settings')).status).toBe(200);
      expect((await call('GET', 'license')).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
  });
});
