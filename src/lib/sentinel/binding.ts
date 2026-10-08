import 'server-only';

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { env } from '@/lib/env';
import { normalizeTypes, stableJson } from './permits';

//
// The cryptographic binding between a persisted SENTINEL approval and the one
// tool call it authorizes.
//
// `signatureFor()` in ./permits.ts is a content digest under a constant that
// lives in this source tree — useful for equality and dedup, worthless as an
// authenticator. This module is the authenticator: it is keyed on a secret the
// server holds and no client ever sees, which is what lets a stored row carry
// authority. Two consequences the rest of the system depends on:
//
// 1. A row whose tool, arguments, run, owner or turn were altered after the
//    escalation was recorded no longer verifies, so it cannot execute. The
//    binding covers all of them, not just the arguments.
//
// 2. Possession of a valid binding is proof that an execution request came from
//    the durable approval path. That is what makes a forged HUMAN_APPROVAL audit
//    record impossible: manufacturing one requires the server secret.
//
// A deployment that resolves no secret fails closed — no approval can be minted
// and none can be redeemed. That is strictly better than minting approvals under
// a predictable key, which would look identical in the database and authorize
// anything.
//

/** Domain separator, so the derived key cannot collide with session signing. */
const BINDING_DOMAIN = 'sentinel-approval-binding-v1';

/** Thrown when no approval-binding secret is available. Always fail closed. */
export class ApprovalBindingUnavailableError extends Error {
  constructor() {
    super(
      'SENTINEL approval binding secret is unavailable. Set SENTINEL_APPROVAL_SECRET or BETTER_AUTH_SECRET.',
    );
    this.name = 'ApprovalBindingUnavailableError';
  }
}

/**
 * The key for the approval binding.
 *
 * `SENTINEL_APPROVAL_SECRET` is used verbatim when set, so the approval binding
 * can be rotated independently of session signing. Otherwise the key is derived
 * from `BETTER_AUTH_SECRET` under a domain separator: the deployment already
 * holds that secret, so this adds no new required configuration and no second
 * auth system, while the separator keeps the derived key useless for forging
 * sessions and vice versa.
 */
export function approvalBindingSecret(): Buffer {
  const explicit = env.SENTINEL_APPROVAL_SECRET;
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
