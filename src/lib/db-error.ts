/**
 * Database errors without query values. The query builder's error message holds the SQL text and every
 * bound value, and a PostgreSQL message or detail can quote a row, so neither belongs in a log line, an
 * audit row or an answer. What is left is what one needs to find the cause: its type and its code
 * (SQLSTATE, or a connection code such as ECONNREFUSED).
 */
const QUERY_ERRORS: ReadonlySet<string> = new Set(['DrizzleQueryError', 'PostgresError']);

export interface DatabaseError {
  /** the class of the innermost error that has a code, else of the innermost error */
  type: string;
  code?: string;
}

/** `err` with everything under `cause`, and the parts of an AggregateError; outermost first. */
function chainOf(err: unknown): Error[] {
  const chain: Error[] = [];
  const queue: unknown[] = [err];
  while (queue.length > 0 && chain.length < 20) {
    const next = queue.shift();
    if (!(next instanceof Error) || chain.includes(next)) continue;
    chain.push(next);
    queue.push(next.cause);
    if (next instanceof AggregateError) queue.push(...(next.errors as unknown[]));
  }
  return chain;
}

const codeOf = (err: Error): string | undefined => {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,50}$/.test(code) ? code : undefined;
};

/** What may be said about `err` when a database error is anywhere in its cause chain, else null. */
export function databaseError(err: unknown): DatabaseError | null {
  const chain = chainOf(err);
  // drizzle's query error keeps the name "Error", so its class name is looked at too
  if (!chain.some((e) => QUERY_ERRORS.has(e.name) || QUERY_ERRORS.has(e.constructor.name))) return null;
  const inner = chain.filter((e) => codeOf(e) !== undefined).at(-1) ?? chain.at(-1)!;
  const code = codeOf(inner);
  return { type: inner.constructor.name, ...(code ? { code } : {}) };
}

/** An error in words for a log line, an audit row or an answer: its message, unless the database is behind it. */
export function errorText(err: unknown, fallback = 'unknown'): string {
  const db = databaseError(err);
  if (db) return `database error (${db.code ?? db.type})`;
  return err instanceof Error ? err.message : fallback;
}

/** The stack frames alone. The text above them repeats the message, so without a clean cut there are none. */
function framesOf(err: Error): string | undefined {
  const at = err.message ? (err.stack ?? '').indexOf(err.message) : -1;
  return at < 0 ? undefined : err.stack!.slice(at + err.message.length).trim() || undefined;
}

/** What is logged in place of `value` when it is a database error; anything else as it is. */
export function loggable(value: unknown): unknown {
  const db = databaseError(value);
  if (!db) return value;
  const stack = framesOf(value as Error);
  // no `message`: pino takes anything with one for an error and would replace the type
  return { ...db, ...(stack ? { stack } : {}) };
}
