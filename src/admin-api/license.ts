/**
 * The License section of Firm settings: see, save and remove the firm's license key. Registered only when
 * the version ships a signing key, so until then these paths answer like any path that does not exist.
 */
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { firms } from '../../db/schema.js';
import { RouterError, errorBody } from '../gateway/errors.js';
import { LICENSE_SETTING, MAX_KEY_TEXT, newerKey, type Licensing } from '../license/index.js';
import type { SessionData } from './session.js';

export interface LicenseRouteDeps {
  db: Db;
  licensing: Licensing;
  requireAdmin: (req: FastifyRequest, reply: FastifyReply) => SessionData | undefined;
  /** `after` never holds the key text, only its id */
  audit: (session: SessionData, keyId: string, action: 'update' | 'delete') => void;
}

export function registerLicenseRoutes(app: FastifyInstance, deps: LicenseRouteDeps): void {
  const { db, licensing } = deps;
  const stateOf = async (session: SessionData) => {
    const firm = await db.query.firms.findFirst({ where: eq(firms.id, session.firmId) });
    return licensing.read(firm?.settings);
  };
  const view = async (session: SessionData) => {
    const { inUse, saved, problems } = await stateOf(session);
    return {
      firmName: inUse?.payload.firm.name ?? null,
      keyId: inUse?.payload.key_id ?? null,
      from: inUse?.from ?? null,
      saved,
      problems,
    };
  };
  const refuse = (reply: FastifyReply, message: string): FastifyReply =>
    reply.code(400).send(errorBody(new RouterError('invalid_request', message)));

  app.get('/admin-api/license', async (req, reply) => {
    const session = deps.requireAdmin(req, reply);
    if (!session) return reply;
    return reply.send(await view(session));
  });

  const body = z.object({ key: z.string().trim().min(1).max(MAX_KEY_TEXT) }).strict();

  app.put('/admin-api/license', async (req, reply) => {
    const session = deps.requireAdmin(req, reply);
    if (!session) return reply;
    const parsed = body.safeParse(req.body);
    if (!parsed.success) return refuse(reply, 'Paste a license key, or choose the .vibekey file.');
    const checked = licensing.check(parsed.data.key);
    if (!checked.ok) return refuse(reply, checked.why);
    const { inUse } = await stateOf(session);
    const same =
      inUse?.payload.key_id === checked.payload.key_id && inUse.payload.seq === checked.payload.seq;
    if (inUse && !same && !newerKey(checked.payload, inUse.payload)) {
      return refuse(
        reply,
        inUse.from === 'file'
          ? `This key is not newer than the one in the key file on the server (${inUse.payload.key_id}), so it would not be used.`
          : `This key is not newer than the one in use (${inUse.payload.key_id}). Remove that one first if you want this one.`,
      );
    }
    // one statement, so it cannot undo another settings change made at the same moment
    await db
      .update(firms)
      .set({
        settings: sql`${firms.settings} || jsonb_build_object(${LICENSE_SETTING}::text, ${parsed.data.key}::text)`,
      })
      .where(eq(firms.id, session.firmId));
    deps.audit(session, checked.payload.key_id, 'update');
    return reply.send(await view(session));
  });

  app.delete('/admin-api/license', async (req, reply) => {
    const session = deps.requireAdmin(req, reply);
    if (!session) return reply;
    const firm = await db.query.firms.findFirst({ where: eq(firms.id, session.firmId) });
    const stored = (firm?.settings as Record<string, unknown> | undefined)?.[LICENSE_SETTING];
    if (typeof stored === 'string') {
      await db
        .update(firms)
        .set({ settings: sql`${firms.settings} - ${LICENSE_SETTING}::text` })
        .where(eq(firms.id, session.firmId));
      const checked = licensing.check(stored);
      deps.audit(session, checked.ok ? checked.payload.key_id : 'unreadable', 'delete');
    }
    return reply.send(await view(session));
  });
}
