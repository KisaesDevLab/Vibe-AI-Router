/**
 * Database errors are logged, audited and answered without query values: only a type and a code are left,
 * whichever route or job failed.
 */
import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { buildApp } from '../src/server/app.js';
import { loadEnv } from '../src/config/env.js';
import { createDb, type DbHandle } from '../src/db/client.js';
import { runCatalogSync } from '../src/catalog/scheduler.js';
import { toRouterError } from '../src/gateway/errors.js';
import { PolicyEngine } from '../src/policy/engine.js';
import { NoopLedger } from '../src/gateway/pipeline.js';
import { StubAdapter } from '../src/gateway/stub-adapter.js';
import { databaseError, errorText } from '../src/lib/db-error.js';
import { createLogger } from '../src/lib/logger.js';
import { SessionStore } from '../src/admin-api/session.js';
import { auditLog, firms, providers } from '../db/schema.js';
import { keyringFromEnv } from '../src/vault/crypto.js';
import { CredentialVault } from '../src/vault/service.js';
import { resetDb } from './helpers.js';
import { DEMO } from '../db/seed.js';

const MARKER = 'marker-value-5521';

let logs = '';
const log = createLogger(
  'debug',
  false,
  new Writable({ write: (c: Buffer, _e, cb) => ((logs += c.toString()), cb()) }),
);
beforeEach(() => {
  logs = '';
});

/** As the driver and the query builder make them: a value in every place that can hold one. */
class PostgresError extends Error {
  override name = 'PostgresError';
  code = '23505';
  detail = `Key (email)=(${MARKER}) already exists.`;
  parameters = [MARKER];
}
const queryError = (cause: Error = new PostgresError(`duplicate: ${MARKER}`)): Error =>
  new DrizzleQueryError('update "firms" set "settings" = $1', [MARKER], cause);

describe('what is left of a database error', () => {
  it('its type and code, however deep it sits', () => {
    const want = { type: 'PostgresError', code: '23505' };
    expect(databaseError(queryError())).toEqual(want);
    expect(databaseError(new PostgresError(MARKER))).toEqual(want);
    expect(databaseError(new Error(`save: ${MARKER}`, { cause: queryError() }))).toEqual(want);
    expect(databaseError(new AggregateError([new Error('one'), queryError()], MARKER))).toEqual(want);
    const refused = Object.assign(new Error(MARKER), { code: 'ECONNREFUSED' });
    expect(databaseError(queryError(refused))).toEqual({ type: 'Error', code: 'ECONNREFUSED' });
    expect(databaseError(queryError(new TypeError(MARKER)))).toEqual({ type: 'TypeError' });
    // a code that is no code is left out
    expect(databaseError(queryError(Object.assign(new Error('x'), { code: `${MARKER} ()` })))).toEqual({
      type: 'Error',
    });
  });

  it('other errors are as they were', () => {
    const err = Object.assign(new Error('no such file'), { code: 'ENOENT' });
    expect(databaseError(err)).toBeNull();
    expect([errorText(err), errorText('text'), errorText(undefined, 'x')]).toEqual([
      'no such file',
      'unknown',
      'x',
    ]);
    const loop = new Error('a');
    loop.cause = loop;
    expect(databaseError(loop)).toBeNull();
    log.error({ err }, 'reading failed');
    expect(JSON.parse(logs)).toMatchObject({
      msg: 'reading failed',
      err: { type: 'Error', message: 'no such file', code: 'ENOENT' },
    });
    expect(logs).toContain('db-error.test');
  });

  it('is all that reaches the log, however the call is written', () => {
    const err = queryError();
    const wrapped = new Error(`save failed: ${err.message}`, { cause: err });
    const child = log.child({ reqId: 'r1' });
    for (const e of [err, wrapped]) {
      child.error({ err: e, url: '/x' }, 'unhandled route error');
      child.error({ err: e });
      child.error(e);
      child.error(e, e.message);
      child.error({ err: e }, e.message);
      child.error({ cause: e }, 'other key');
      child.error('text %s', e);
    }
    const lines = logs.trim().split('\n');
    expect(lines).toHaveLength(14);
    for (const line of lines) expect(line).toContain('23505');
    expect(logs).not.toContain(MARKER);
    expect(logs).not.toContain('update \\"firms\\"');
    const first = JSON.parse(lines[0]!) as { err: { stack: string } };
    expect(first).toMatchObject({
      url: '/x',
      reqId: 'r1',
      msg: 'unhandled route error',
      err: { type: 'PostgresError', code: '23505' },
    });
    expect(first.err.stack).toMatch(/^at .*db-error\.test/); // still says where
  });

  it("is all that Fastify's own error handler logs", async () => {
    const bare = Fastify({ loggerInstance: log as FastifyBaseLogger });
    bare.get('/x', () => {
      throw queryError();
    });
    expect((await bare.inject('/x')).statusCode).toBe(500);
    await bare.close();
    expect(logs).toContain('database error (23505)');
    expect(logs).not.toContain(MARKER);
  });

  it('is all an answer or an audit entry says', () => {
    expect(toRouterError(queryError()).message).toBe('database error (23505)');
    expect(toRouterError(new Error('other')).message).toBe('other');
  });
});

const url = process.env['VIBE_ROUTER_TEST_DATABASE_URL'];

describe.skipIf(!url)('a failing database under the running router', () => {
  let handle: DbHandle;
  let app: FastifyInstance;
  let cookie = '';
  let providerId = '';
  let firmId = '';

  /** Every write to `table` fails, with the new row quoted in PostgreSQL's own message. */
  const breakTable = async (table: string): Promise<void> => {
    await handle.db.execute(
      sql.raw(`CREATE OR REPLACE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'refused %', NEW::text USING ERRCODE = '23514', DETAIL = NEW::text; END $$`),
    );
    await handle.db.execute(
      sql.raw(
        `CREATE TRIGGER refuse BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_write()`,
      ),
    );
  };
  const send = async (method: 'PUT' | 'POST', path: string, payload: object) =>
    app.inject({
      method,
      url: `/admin-api/${path}`,
      headers: { cookie, 'x-vibe-admin': '1' },
      payload,
    });
  const expectOnlyTheCode = (): void => {
    expect(logs).toContain('23514');
    expect(logs).not.toContain('refused');
    expect(logs).not.toContain('Failed query');
    expect(logs).not.toMatch(/"(params|parameters|query|detail|where)"/);
  };

  beforeAll(async () => {
    await resetDb(url as string);
    handle = createDb(url as string, 3);
    firmId = (await handle.db.query.firms.findFirst())!.id;
    const [row] = await handle.db
      .insert(providers)
      .values({ firmId, kind: 'anthropic', label: 'Cloud', baseUrl: 'https://api.anthropic.com' })
      .returning();
    providerId = row!.id;
    const keyring = keyringFromEnv({
      MASTER_KEY: randomBytes(32).toString('base64'),
      MASTER_KEY_VERSION: 1,
    })!;
    app = buildApp({
      env: loadEnv({ DATABASE_URL: url as string, NODE_ENV: 'test' }),
      gateway: {
        deps: {
          db: handle.db,
          adapters: { forKind: () => new StubAdapter() },
          ledger: new NoopLedger(),
          log,
          engine: new PolicyEngine(handle.db),
        },
      },
      adminApi: {
        sessions: new SessionStore('db-error-test-secret'),
        secureCookies: false,
        vault: new CredentialVault(handle.db, keyring, log, 24),
        adapterFor: () => undefined,
      },
    });
    // NODE_ENV=test silences the app's own logger; the request loggers are what is under test
    app.addHook('onRequest', (req, _reply, done) => {
      req.log = log.child({ reqId: req.id });
      done();
    });
    const login = await app.inject({
      method: 'POST',
      url: '/admin-api/auth/login',
      payload: { email: DEMO.adminEmail, password: DEMO.adminPassword },
    });
    cookie = String(login.headers['set-cookie']).split(';')[0]!;
  });
  afterEach(async () => {
    for (const t of ['firms', 'provider_credentials', 'models']) {
      await handle.db.execute(sql.raw(`DROP TRIGGER IF EXISTS refuse ON ${t}`));
    }
  });
  afterAll(async () => {
    await app?.close();
    await handle?.db.execute(sql.raw('DROP FUNCTION IF EXISTS refuse_write()'));
    await handle?.close();
  });

  it('a settings save logs none of the settings, old or new', async () => {
    await handle.db
      .update(firms)
      .set({ settings: { stored_before: `old-${MARKER}` } })
      .where(eq(firms.id, firmId));
    await breakTable('firms');
    const res = await send('PUT', 'settings', { banned_model_patterns: [`new-${MARKER}`] });
    expect([res.statusCode, res.json()]).toEqual([
      500,
      { error: { message: 'internal error', code: 'unknown' } },
    ]);
    expectOnlyTheCode();
    expect(logs).not.toContain(MARKER);
  });

  it('a credential save logs and answers with neither the credential nor its sealed form', async () => {
    await breakTable('provider_credentials');
    const res = await send('POST', `providers/${providerId}/credentials`, { apiKey: `sk-${MARKER}` });
    expect(res.statusCode).toBe(500);
    // this route answers with the error's words, so they are looked at like a log line
    logs += res.body;
    expectOnlyTheCode();
    expect(logs).not.toContain(MARKER);
    expect(logs).not.toContain('A256GCM');
    expect(logs).not.toContain(MARKER.slice(-4));
  });

  it('a failing job leaves the values out of the log and the audit trail', async () => {
    await breakTable('models');
    const report = await runCatalogSync(handle.db, log);
    expect(report?.skipped.length).toBeGreaterThan(0);
    for (const s of report!.skipped.filter((s) => s.includes('database'))) {
      expect(s).toMatch(/ \(database error \(23514\)\)$/);
    }
    const audited = JSON.stringify(await handle.db.select().from(auditLog));
    expect(audited + logs + JSON.stringify(report)).not.toMatch(/Failed query|refused/);
  });
});
