import 'server-only';

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { env } from '@/lib/env';
import { normalizeTypes, stableJson } from './permits';

//
// The two identities a persisted Causelark Security approval carries, and the reason they
// must stay distinct:
//
// `actionDigest()` — "this exact action". A nonce-free digest over
// (runId, turnId, toolName, canonical arguments). Two rows describing the same
// action always produce the same value, which is what lets the database enforce
// "one approval per action per turn" and "one execution per action per run".
// It is not an authenticator and is not keyed on a secret.
//
// `approvalBinding()` — "this exact authorization row is authentic and has not
// been altered". An HMAC over the same fields *plus* the row's `bindingNonce`,
// keyed on a secret the server holds and no client ever sees, which is what lets
// a stored row carry authority. Two consequences the rest of the system depends
// on:
//
// 1. A row whose tool, arguments, run, owner or turn were altered after the
//    escalation was recorded no longer verifies, so it cannot execute. The
//    binding covers all of them, not just the arguments.
//
// 2. Possession of a valid binding is proof that an execution request came from
//    the durable approval path. That is what makes a forged HUMAN_APPROVAL audit
//    record impossible: manufacturing one requires the server secret.
//
// Collapsing the two into one value is the mistake this split exists to prevent.
// A digest that included the nonce cannot be an identity — two rows for one
// action would never match — and a digest that omitted it could not be an
// authenticator, because it would be recomputable by anyone holding the row.
//
// A deployment that resolves no secret fails closed — no approval can be minted
// and none can be redeemed. That is strictly better than minting approvals under
// a predictable key, which would look identical in the database and authorize
// anything.
//

/** Domain separator, so the derived key cannot collide with session signing. */
const BINDING_DOMAIN = 'sentinel-approval-binding-v1';

/** Domain separator for the action digest, kept apart from the binding's. */
const ACTION_DIGEST_DOMAIN = 'sentinel-action-digest-v1';

/** Thrown when no approval-binding secret is available. Always fail closed. */
export class ApprovalBindingUnavailableError extends Error {
  constructor() {
    super(
      'Causelark Security approval binding secret is unavailable. Set CAUSELARK_SECURITY_APPROVAL_SECRET or BETTER_AUTH_SECRET.',
    );
    this.name = 'ApprovalBindingUnavailableError';
  }
}

/**
 * The key for the approval binding.
 *
 * `CAUSELARK_SECURITY_APPROVAL_SECRET` is used verbatim when set, so the approval binding
 * can be rotated independently of session signing. Otherwise the key is derived
 * from `BETTER_AUTH_SECRET` under a domain separator: the deployment already
 * holds that secret, so this adds no new required configuration and no second
 * auth system, while the separator keeps the derived key useless for forging
 * sessions and vice versa.
 */
export function approvalBindingSecret(): Buffer {
  const explicit = env.CAUSELARK_SECURITY_APPROVAL_SECRET;
  if (typeof explicit === 'string' && explicit.length >= 32) return Buffer.from(explicit, 'utf8');
  const session = env.BETTER_AUTH_SECRET;
  if (typeof session === 'string' && session.length > 0)
    return createHmac('sha256', session).update(BINDING_DOMAIN).digest();
  throw new ApprovalBindingUnavailableError();
}

/** Whether a binding can be computed at all. Callers use this to fail closed. */
export function approvalBindingAvailable(): boolean {
  try {
    approvalBindingSecret();
    return true;
  } catch {
    return false;
  }
}

/**
 * Per-approval nonce, mixed into the binding.
 *
 * Without it, two escalations of the same action by the same owner in the same
 * turn would carry byte-identical bindings, and a binding lifted from one row
 * would verify against the other.
 */
export function newBindingNonce(): string {
  return randomBytes(16).toString('hex');
}

/**
 * The nonce-free identity of one proposed action.
 *
 * Deliberately *not* keyed on a secret and deliberately *not* containing the
 * approval's nonce, id, lease or any timestamp. It answers exactly one question
 * — "are these two rows about the same action?" — and it must answer it the same
 * way forever: a dedup key that changed when a secret rotated, or that differed
 * between two rows for one action, would be worthless. Anything this value is
 * used for (the two unique constraints, the execution ledger's at-most-once key)
 * depends on equality, not on unforgeability. Unforgeability is the binding's
 * job, and it keeps it.
 */
export interface ActionIdentity {
  runId: string;
  turnId: string;
  toolName: string;
  arguments: Record<string, unknown>;
}

function canonicalAction(identity: ActionIdentity): string {
  return stableJson({
    domain: ACTION_DIGEST_DOMAIN,
    runId: identity.runId,
    turnId: identity.turnId,
    tool: identity.toolName,
    input: normalizeTypes(identity.arguments),
  });
}

/**
 * The digest of one proposed action, in canonical form.
 *
 * Every escalation of the same action in the same turn resolves to this one
 * value, which is what makes `UNIQUE(runId, turnId, actionDigest)` on
 * `SentinelApproval` collapse a repeated escalation into a single redeemable
 * approval, and `UNIQUE(runId, actionDigest)` on `SentinelExecutionLedger`
 * refuse a second execution of an action the run has already executed.
 *
 * It is not an authenticator: it is recomputable by anyone who knows the
 * action, and nothing in the system accepts it as proof of anything. Redemption
 * requires `argumentsHmac` to verify.
 */
export function actionDigest(identity: ActionIdentity): string {
  return createHash('sha256').update(canonicalAction(identity)).digest('hex');
}

/**
 * Everything the binding covers. Changing any field invalidates it.
 *
 * `arguments` is the server-captured argument object — the authoritative one
 * written at escalation time, never a client-supplied copy.
 */
export interface ApprovalBindingSubject {
  runId: string;
  ownerId: string;
  turnId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  bindingNonce: string;
}

function canonicalSubject(subject: ApprovalBindingSubject): string {
  return stableJson({
    domain: BINDING_DOMAIN,
    runId: subject.runId,
    ownerId: subject.ownerId,
    turnId: subject.turnId,
    tool: subject.toolName,
    input: normalizeTypes(subject.arguments),
    nonce: subject.bindingNonce,
  });
}

/** The binding HMAC for one proposed action. */
export function approvalBinding(subject: ApprovalBindingSubject): string {
  return createHmac('sha256', approvalBindingSecret())
    .update(canonicalSubject(subject))
    .digest('hex');
}

/**
 * Whether `candidate` is the binding for `subject`.
 *
 * Compared in constant time, and false — never throwing — for a malformed
 * candidate or an unavailable secret, so every caller gets the same closed
 * answer regardless of why verification could not succeed.
 */
export function verifyApprovalBinding(
  subject: ApprovalBindingSubject,
  candidate: string | null | undefined,
): boolean {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  let expected: string;
  try {
    expected = approvalBinding(subject);
  } catch {
    return false;
  }
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(candidate, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
