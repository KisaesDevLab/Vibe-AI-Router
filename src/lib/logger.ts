import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import { databaseError, errorText, loggable } from './db-error.js';

/**
 * Structured logger. Redaction paths are configured BEFORE any AI traffic exists (Phase 0.10):
 * prompt bodies must never appear in logs — a hard product invariant. These paths cover the
 * envelope (`messages`), OpenAI-shaped responses (`choices`), Anthropic-shaped responses
 * (`content`), and credential material.
 */
export const REDACT_PATHS = [
  'req.body.messages',
  'req.body.tools',
  'res.body.choices',
  'res.body.content',
  'body.messages',
  'body.choices',
  'body.content',
  'messages',
  'choices',
  '*.messages',
  '*.choices',
  '*.apiKey',
  '*.api_key',
  '*.authorization',
  'req.headers.authorization',
  'req.headers["x-api-key"]',
];

/**
 * Every log call passes here, in child loggers and in Fastify's own calls too, so a database error is
 * logged without query values whoever logs it (src/lib/db-error.ts). A hook rather than a serializer,
 * because pino also takes the error's message as the line's text.
 */
function withoutQueryValues(args: unknown[]): unknown[] {
  const [first, ...rest] = args;
  const err = first instanceof Error ? first : (first as { err?: unknown } | null | undefined)?.err;
  const failed = err instanceof Error && databaseError(err) !== null;
  const words = rest.map((a) => {
    if (failed && typeof a === 'string' && a.includes(err.message)) return errorText(err);
    return databaseError(a) ? errorText(a) : a;
  });
  if (failed && words.length === 0) words.push(errorText(err));
  if (first instanceof Error) return [failed ? { err: loggable(first) } : first, ...words];
  if (typeof first !== 'object' || first === null) return [first, ...words];
  if (!Object.values(first).some((v) => databaseError(v) !== null)) return [first, ...words];
  return [Object.fromEntries(Object.entries(first).map(([k, v]) => [k, loggable(v)])), ...words];
}

export function createLogger(
  level: string,
  pretty: boolean,
  destination?: DestinationStream,
): Logger {
  const options: LoggerOptions = {
    level,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    base: { service: 'vibe-ai-router' },
    hooks: {
      logMethod(args, method) {
        method.apply(this, withoutQueryValues(args) as Parameters<typeof method>);
      },
    },
    ...(pretty && !destination
      ? { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss' } } }
      : {}),
  };
  return destination ? pino(options, destination) : pino(options);
}
