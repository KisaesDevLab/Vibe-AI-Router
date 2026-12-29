/**
 * The offline license-key checker: a subset of Kisaes' own license library (copied 2026-12-27), because
 * that package is not published. date.ts, model.ts and verify.ts hold what checking a key needs, with that
 * code unchanged; only import paths, comments and line breaks differ (this repository's zod 3 ships the v4
 * API as 'zod/v4'). Date formatting, the rules about what a key covers and everything that signs keys are
 * left out. Take a new copy instead of editing it, together with test/license-vectors.
 */
export { verifyKey, verifyRevocations } from './verify.js';
export type { KeyPayload, RevocationList, VerifyReason } from './model.js';
