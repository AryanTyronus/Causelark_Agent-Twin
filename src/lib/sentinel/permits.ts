import { createHmac, randomBytes } from 'node:crypto';

export function normalizeTypes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeTypes);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, child]) => [
        key,
        normalizeTypes(child),
      ]),
    );
  }
  return value;
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface ExecutionPermit {
  signature: string;
  toolName: string;
  runId: string;
  nonce: string;
  token: string;
}

/**
 * A content digest of one (tool, arguments) pair, in canonical form.
 *
 * This is NOT an authenticator and must never be used as one: the key below is
 * a public constant in this source tree, so anyone can recompute the value. Its
 * only jobs are in-process equality and replay dedup, where a digest is exactly
 * what is wanted and the canonicalization is the hard part.
 *
 * The security binding that makes a persisted approval authorize an execution
 * is `approvalBinding()` in ./binding.ts, which is keyed on a server-held
 * secret. Keeping the two separate is deliberate — this function stays in
 * parity with the Python reference's signature, and the durable binding is a
 * distinct value with a distinct key and a distinct purpose.
 */
export function signatureFor(toolName: string, input: Record<string, unknown>): string {
  const canonical = stableJson({ tool: toolName, input: normalizeTypes(input) });
  return createHmac('sha256', 'sentinel-signature-v1').update(canonical).digest('hex');
}

/** Argument keys that name an approval rather than describing the action. */
const APPROVAL_REFERENCE_KEYS = new Set(['approval_id', 'approvalId']);

/**
 * The key under which an APPROVED approval vouches for one exact action.
 *
 * Risk scoring may only stop flagging a write as unapproved when the approval
 * reference in the tool input resolves to a real, already-APPROVED approval for
 * *this* tool and *these* arguments. Binding the id to the action's canonical
 * signature is what makes that true: citing some other approval's id — or a
 * still-PENDING one — produces a key nothing holds.
 *
 * The approval-reference keys are stripped before signing, because the approval
 * was recorded for the action without them.
 */
export function approvalReferenceKey(
  approvalId: string,
  toolName: string,
  input: Record<string, unknown>,
): string {
  const describing = Object.fromEntries(
    Object.entries(input).filter(([key]) => !APPROVAL_REFERENCE_KEYS.has(key)),
  );
  return `${approvalId}|${signatureFor(toolName, describing)}`;
}

export class PermitAuthority {
  private readonly secret = randomBytes(32);
  private readonly liveNonces = new Set<string>();
  private readonly consumedNonces = new Set<string>();
  private readonly executedSignatures = new Set<string>();

  constructor(readonly runId: string) {}

  hasExecuted(signature: string): boolean {
    return this.executedSignatures.has(signature);
  }

  claimExecution(signature: string): boolean {
    if (this.executedSignatures.has(signature)) return false;
    this.executedSignatures.add(signature);
    return true;
  }

  releaseExecution(signature: string): void {
    this.executedSignatures.delete(signature);
  }

  mint(toolName: string, input: Record<string, unknown>): ExecutionPermit {
    const signature = signatureFor(toolName, input);
    const nonce = randomBytes(16).toString('hex');
    this.liveNonces.add(nonce);
    return {
      signature,
      toolName,
      runId: this.runId,
      nonce,
      token: this.token(signature, nonce),
    };
  }

  verify(permit: unknown, toolName: string, input: Record<string, unknown>): boolean {
    if (!permit || typeof permit !== 'object') return false;
    const candidate = permit as Partial<ExecutionPermit>;
    if (!candidate.nonce || !candidate.token || !candidate.signature) return false;
    if (!this.liveNonces.has(candidate.nonce)) return false;
    if (candidate.runId !== this.runId) return false;
    if (candidate.toolName !== toolName) return false;
    if (candidate.signature !== signatureFor(toolName, input)) return false;
    return candidate.token === this.token(candidate.signature, candidate.nonce);
  }

  consume(permit: unknown, toolName: string, input: Record<string, unknown>): boolean {
    if (!this.verify(permit, toolName, input)) return false;
    const nonce = (permit as ExecutionPermit).nonce;
    this.liveNonces.delete(nonce);
    this.consumedNonces.add(nonce);
    return true;
  }

  /**
   * Whether this permit was actually consumed at the tool boundary.
   *
   * The engine checks this after the executor returns. An executor that ignored
   * its permit — and so ran arguments the engine never authorized — leaves the
   * nonce unconsumed, and the engine fails the call closed rather than trusting
   * a result it cannot attribute to an authorized call.
   *
   * Recorded separately from `liveNonces` so it survives `revoke()`, which only
   * ends a permit's liveness.
   */
  wasConsumed(nonce: string | undefined): boolean {
    return nonce != null && this.consumedNonces.has(nonce);
  }

  revoke(permit: unknown): void {
    if (permit && typeof permit === 'object') {
      const nonce = (permit as Partial<ExecutionPermit>).nonce;
      if (nonce) this.liveNonces.delete(nonce);
    }
  }

  private token(signature: string, nonce: string): string {
    return createHmac('sha256', this.secret)
      .update(`${this.runId}|${signature}|${nonce}`)
      .digest('hex');
  }
}
