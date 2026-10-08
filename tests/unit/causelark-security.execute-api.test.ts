// @vitest-environment node
//
// The execute endpoint: the HTTP surface of redemption.
//
// `redeemApproval`'s own invariants are covered in causelark-security.redemption.test.ts.
// What matters here is the boundary: that an unauthenticated caller is refused
// before anything is read, that a run belonging to someone else is a 404, that
// the request body is not a channel for describing the action, and that each
// refusal reaches the client as a status an operator can act on rather than a
// generic failure.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedemptionResult } from '@/lib/causelark-security/redeem';

const mocks = vi.hoisted(() => ({
  unauthenticated: false,
  ownerId: 'user-1',
  runs: new Map<string, { id: string; ownerId: string }>(),
  /** What the redemption path will report, per test. */
  outcome: null as RedemptionResult | null,
  /** Every argument list `redeemApproval` was called with. */
  calls: [] as unknown[][],
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/env', () => ({
  env: { BETTER_AUTH_SECRET: 'test-session-secret-for-causelark-security-binding' },
}));
vi.mock('@/lib/require-auth', () => ({
  requireAuth: async () => {
    if (mocks.unauthenticated) throw Response.json({ error: 'Unauthorized' }, { status: 401 });
    return { id: mocks.ownerId, email: 'owner@example.test', name: 'Owner' };
  },
}));
vi.mock('@/lib/db', () => ({
  prisma: {
    simulationRun: {
      async findFirst(args: { where: Record<string, unknown> }) {
        const run = mocks.runs.get(String(args.where.id));
        if (!run || run.ownerId !== args.where.ownerId) return null;
        return { ...run, actions: [], events: [], toolCalls: [] };
      },
    },
  },
}));
vi.mock('@/lib/causelark-security/redeem', () => ({
  async redeemApproval(...args: unknown[]) {
    mocks.calls.push(args);
    return mocks.outcome;
  },
}));

import { POST as executeApproval } from '@/app/api/simulations/runs/[runId]/security/approvals/[approvalId]/execute/route';

const BASE = 'http://localhost/api';
const RUN_ID = 'run-1';
const OTHER_RUN_ID = 'run-2';

function executed(result: unknown): RedemptionResult {
  return { status: 'EXECUTED', code: 'EXECUTED', reason: null, approvalId: 'approval-1', result };
}

function refused(code: RedemptionResult['code'], reason: string): RedemptionResult {
  return { status: 'REFUSED', code, reason, approvalId: 'approval-1' };
}

beforeEach(() => {
  mocks.unauthenticated = false;
  mocks.ownerId = 'user-1';
  mocks.runs = new Map([
    [RUN_ID, { id: RUN_ID, ownerId: 'user-1' }],
    [OTHER_RUN_ID, { id: OTHER_RUN_ID, ownerId: 'user-2' }],
  ]);
  mocks.outcome = executed({ delivered: true });
  mocks.calls = [];
});

async function execute(runId: string, approvalId: string, body?: unknown) {
  const response = await executeApproval(
    new Request(`${BASE}/x`, {
      method: 'POST',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({ runId, approvalId }) },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe('POST Causelark Security approval execute', () => {
  it('refuses an unauthenticated caller before touching the approval', async () => {
    mocks.unauthenticated = true;

    const { status } = await execute(RUN_ID, 'approval-1');

    expect(status).toBe(401);
    expect(mocks.calls).toHaveLength(0);
  });

  it("hides another user's run behind a 404 without attempting redemption", async () => {
    const { status } = await execute(OTHER_RUN_ID, 'approval-1');

    expect(status).toBe(404);
    expect(mocks.calls).toHaveLength(0);
  });

  it('passes only the approval id, the session and the run scope', async () => {
    // The whole interface. Nothing a caller sends can name a tool, arguments, a
    // signature, a permit or an approver, because there is nowhere to put them.
    await execute(RUN_ID, 'approval-1', {
      toolName: 'wire_transfer',
      arguments: { amount: 1_000_000 },
      approver: { userId: 'attacker' },
      argumentsHmac: 'f'.repeat(64),
    });

    expect(mocks.calls).toHaveLength(1);
    const [approvalId, session, scope] = mocks.calls[0] as [
      string,
      { id: string },
      { runId: string },
    ];
    expect(approvalId).toBe('approval-1');
    expect(session.id).toBe('user-1');
    expect(scope).toEqual({ runId: RUN_ID });
    expect(mocks.calls[0]).toHaveLength(3);
  });

  it('returns the tool result on a successful execution', async () => {
    mocks.outcome = executed({ delivered: true, to: 'ops@corp.example' });

    const { status, body } = await execute(RUN_ID, 'approval-1');

    expect(status).toBe(200);
    expect(body).toMatchObject({
      approvalId: 'approval-1',
      status: 'EXECUTED',
      result: { delivered: true, to: 'ops@corp.example' },
    });
  });

  it('maps each refusal to a status an operator can act on', async () => {
    const cases: Array<[RedemptionResult['code'], number]> = [
      ['NOT_FOUND', 404],
      ['INVALID_STATE', 409],
      ['EXPIRED', 410],
      ['RUN_NOT_EXECUTABLE', 409],
      ['BINDING_INVALID', 409],
      ['TOOL_NOT_EXECUTABLE', 409],
      ['ALREADY_REDEEMED', 409],
      ['POLICY_REFUSED', 403],
    ];

    for (const [code, expected] of cases) {
      mocks.outcome = refused(code, `refused: ${code}`);
      const { status, body } = await execute(RUN_ID, 'approval-1');
      expect(status, code).toBe(expected);
      if (code !== 'NOT_FOUND') expect(body.code).toBe(code);
    }
  });

  it('reports an unknown execution outcome as a server-side problem, not a client error', async () => {
    // An INDETERMINATE redemption is not something the caller can fix by
    // retrying — and must not look like it is.
    mocks.outcome = {
      status: 'INDETERMINATE',
      code: 'OUTCOME_UNKNOWN',
      reason: 'connection reset while reading the response',
      approvalId: 'approval-1',
    };

    const { status, body } = await execute(RUN_ID, 'approval-1');

    expect(status).toBe(500);
    expect(body).toMatchObject({ status: 'INDETERMINATE', code: 'OUTCOME_UNKNOWN' });
  });

  it('reports a definite execution failure separately from an unknown one', async () => {
    mocks.outcome = {
      status: 'FAILED',
      code: 'EXECUTION_FAILED',
      reason: 'the tool is not registered',
      approvalId: 'approval-1',
    };

    const { status, body } = await execute(RUN_ID, 'approval-1');

    expect(status).toBe(502);
    expect(body).toMatchObject({ status: 'FAILED', code: 'EXECUTION_FAILED' });
  });

  it('never echoes the refusal back as a success', async () => {
    mocks.outcome = refused('POLICY_REFUSED', 'Policy now blocks this call');

    const { status, body } = await execute(RUN_ID, 'approval-1');

    expect(status).toBe(403);
    expect(body.result).toBeUndefined();
    expect(body.error).toMatch(/policy now blocks/i);
  });
});
