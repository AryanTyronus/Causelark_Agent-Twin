import { createHmac, randomBytes } from 'node:crypto';

function normalizeTypes(value: unknown): unknown {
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

function stableJson(value: unknown): string {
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

export function signatureFor(toolName: string, input: Record<string, unknown>): string {
  const canonical = stableJson({ tool: toolName, input: normalizeTypes(input) });
  return createHmac('sha256', 'sentinel-signature-v1').update(canonical).digest('hex');
}

export class PermitAuthority {
  private readonly secret = randomBytes(32);
  private readonly liveNonces = new Set<string>();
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
    this.liveNonces.delete((permit as ExecutionPermit).nonce);
    return true;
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
