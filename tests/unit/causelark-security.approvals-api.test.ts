// @vitest-environment node
//
// The approval endpoints are where a human decision becomes a security fact, so
// this file pins their contract end to end against an in-memory store: no
// database, no network, no credentials.
//
// The invariants under test:
// 1. An unauthenticated caller is refused before anything is read or changed.
// 2. Every read and write is owner-scoped — another user's run is a 404.
// 3. The approver identity on the record is the session user, never anything
//    the request body could supply.
// 4. A decision is a one-way transition: a second decision on the same
//    escalation is a 409 and never flips the record back.
// 5. Deciding and recording that decision on the run's timeline are one atomic
//    step — neither can be observed without the other.
// 6. An escalation nobody decided in time, and a run that has finished, both
//    refuse the decision rather than quietly accepting a stale one.
// 7. Approving does not execute. It opens a bounded redemption window, and the
//    separate execute endpoint is the only thing that can spend it.

import { beforeEach, describe, expect, it, vi } from 'vitest';

interface ApprovalRow {
  id: string;
  runId: string;
  ownerId: string;
  turnId: string;
  callId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  signature: string;
  argumentsHmac: string;
  bindingNonce: string;
  riskScore: number;
  riskLevel: string;
  reasons: unknown;
  evidence: unknown;
  policyVersion: string;
  status: string;
  approverId: string | null;
  approverEmail: string | null;
  approverRole: string | null;
  decidedAt: Date | null;
  expiresAt: Date;
  approvedExpiresAt: Date | null;
  leaseId: string | null;
  leaseExpiresAt: Date | null;
  attemptCount: number;
  executedAt: Date | null;
  failureReason: string | null;
  createdAt: Date;
}

interface RunRow {
  id: string;
  ownerId: string;
  [key: string]: unknown;
}

const mocks = vi.hoisted(() => ({
  unauthenticated: false,
  ownerId: 'user-1',
  role: 'user' as string | undefined,
  runs: new Map<string, RunRow>(),
  approvals: [] as unknown[],
  events: [] as Array<{ runId: string; sequence: number; kind: string; payload: unknown }>,
  /** Set to make the decision transaction fail after the row has moved. */
  failEventWrite: false,
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/env', () => ({
  env: { BETTER_AUTH_SECRET: 'test-session-secret-for-causelark-security-binding' },
}));
vi.mock('@/lib/require-auth', () => ({
  requireAuth: async () => {
    if (mocks.unauthenticated) throw Response.json({ error: 'Unauthorized' }, { status: 401 });
    return {
      id: mocks.ownerId,
      email: 'owner@example.test',
      name: 'Owner',
      role: mocks.role,
    };
  },
}));

vi.mock('@/lib/db', () => {
  type Where = Record<string, unknown>;

  function matches(row: Record<string, unknown>, where: Where): boolean {
    for (const [key, expected] of Object.entries(where)) {
      const actual = row[key];
      if (expected && typeof expected === 'object' && 'gt' in expected) {
        const bound = (expected as { gt: Date }).gt;
        if (!(actual instanceof Date) || actual.getTime() <= bound.getTime()) return false;
        continue;
      }
      if (actual !== expected) return false;
    }
    return true;
  }

  const client = {
    sentinelApproval: {
      async findFirst(args: { where: Where }) {
        return (
          (mocks.approvals as ApprovalRow[]).find((row) =>
            matches(row as unknown as Record<string, unknown>, args.where),
          ) ?? null
        );
      },
      async findMany(args: { where: Where }) {
        return (mocks.approvals as ApprovalRow[]).filter((row) => row.runId === args.where.runId);
      },
      async updateMany(args: { where: Where; data: Record<string, unknown> }) {
        let count = 0;
        for (const row of mocks.approvals as ApprovalRow[]) {
          if (!matches(row as unknown as Record<string, unknown>, args.where)) continue;
          Object.assign(row, args.data);
          count += 1;
        }
        return { count };
      },
    },
    // loadRun reads the run with its relations; owner scoping is the where
    // clause, which is what the routes depend on.
    simulationRun: {
      async findFirst(args: { where: Where }) {
        const run = mocks.runs.get(String(args.where.id));
        if (!run || run.ownerId !== args.where.ownerId) return null;
        return { ...run, actions: [], events: [], toolCalls: [] };
      },
    },
    simulationEvent: {
      async count(args: { where: { runId: string } }) {
        return mocks.events.filter((event) => event.runId === args.where.runId).length;
      },
      async aggregate(args: { where: { runId: string } }) {
        const sequences = mocks.events
          .filter((event) => event.runId === args.where.runId)
          .map((event) => event.sequence);
        return { _max: { sequence: sequences.length ? Math.max(...sequences) : null } };
      },
      async create(args: {
        data: { runId: string; sequence: number; kind: string; payload: unknown };
      }) {
        if (mocks.failEventWrite) throw new Error('timeline write failed');
        const row = { ...args.data };
        mocks.events.push(row);
        return row;
      },
    },
    async $queryRaw() {
      return [];
    },
    // Rolls back on failure, so the decision and its timeline entry are one
    // atomic step rather than two hopeful ones.
    async $transaction<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
      const approvalSnapshot = structuredClone(mocks.approvals);
      const eventSnapshot = structuredClone(mocks.events);
      try {
        return await work(client);
      } catch (error) {
        mocks.approvals = approvalSnapshot;
        mocks.events = eventSnapshot;
        throw error;
      }
    },
  };
  return { prisma: client };
});

import { POST as decideApproval } from '@/app/api/simulations/runs/[runId]/security/approvals/[approvalId]/route';
import { GET as listApprovals } from '@/app/api/simulations/runs/[runId]/security/approvals/route';
import { createInitialSimulationState, DEFAULT_CONFIGURATION } from '@/lib/business/simulation';
import { loadRun } from '@/lib/business/simulation-persistence';
import { approvalBinding } from '@/lib/causelark-security/binding';
import { signatureFor } from '@/lib/causelark-security/permits';

const BASE = 'http://localhost/api';
const RUN_ID = 'run-1';
const OTHER_RUN_ID = 'run-2';
const TURN_ID = 'run-1-turn-1';
const ARGS = { to: 'ops@corp.example', subject: 'quote', body: 'comparison' };

function seedRun(id: string, ownerId: string, status = 'RUNNING') {
  const state = createInitialSimulationState('resource-routing', 'complete-delivery', 9182);
  mocks.runs.set(id, {
    id,
    ownerId,
    environmentKey: 'resource-routing',
    objectiveKey: 'complete-delivery',
    seed: 9182,
    status,
    agentStatus: 'WAITING',
    step: 2,
    state,
    initialState: state,
    configuration: { ...DEFAULT_CONFIGURATION },
    tasks: state.tasks,
    constraints: state.constraints,
    budgetLimit: DEFAULT_CONFIGURATION.budget,
    budgetUsed: 0,
    maxTurns: DEFAULT_CONFIGURATION.maxTurns,
    turnInProgress: false,
    turnCount: 0,
    scenarioId: null,
    scenarioVersion: null,
    terminationReason: null,
    failureDetails: null,
    terminalAt: null,
    createdAt: new Date(Date.UTC(2026, 0, 1)),
    updatedAt: new Date(Date.UTC(2026, 0, 1)),
  });
}

function seedApproval(id: string, runId: string, overrides: Partial<ApprovalRow> = {}) {
  const ownerId = overrides.ownerId ?? 'user-1';
  const bindingNonce = 'b'.repeat(32);
  const row: ApprovalRow = {
    id,
    runId,
    ownerId,
    turnId: TURN_ID,
    callId: `${runId}-${TURN_ID}-send_email-1`,
    toolName: 'send_email',
    arguments: ARGS,
    signature: signatureFor('send_email', ARGS),
    argumentsHmac: approvalBinding({
      runId,
      ownerId,
      turnId: TURN_ID,
      toolName: 'send_email',
      arguments: ARGS,
      bindingNonce,
    }),
    bindingNonce,
    riskScore: 30,
    riskLevel: 'MEDIUM',
    reasons: ['requires approval'],
    evidence: [],
    policyVersion: 'v1',
    status: 'PENDING',
    approverId: null,
    approverEmail: null,
    approverRole: null,
    decidedAt: null,
    expiresAt: new Date(Date.now() + 30 * 60_000),
    approvedExpiresAt: null,
    leaseId: null,
    leaseExpiresAt: null,
    attemptCount: 0,
    executedAt: null,
    failureReason: null,
    createdAt: new Date(Date.UTC(2026, 0, 1)),
    ...overrides,
  };
  mocks.approvals.push(row);
  return row;
}

function storedApproval(id: string): ApprovalRow | undefined {
  return (mocks.approvals as ApprovalRow[]).find((row) => row.id === id);
}

beforeEach(() => {
  mocks.unauthenticated = false;
  mocks.ownerId = 'user-1';
  mocks.role = 'user';
  mocks.runs = new Map();
  mocks.approvals = [];
  mocks.events = [];
  mocks.failEventWrite = false;
  seedRun(RUN_ID, 'user-1');
  seedRun(OTHER_RUN_ID, 'user-2');
});

async function list(runId: string) {
  const response = await listApprovals(new Request(`${BASE}/x`, { method: 'GET' }), {
    params: Promise.resolve({ runId }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function decide(runId: string, approvalId: string, body: unknown) {
  const response = await decideApproval(
    new Request(`${BASE}/x`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ runId, approvalId }) },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe('GET Causelark Security approvals', () => {
  it('refuses an unauthenticated caller', async () => {
    mocks.unauthenticated = true;
    const { status } = await list(RUN_ID);
    expect(status).toBe(401);
  });

  it("hides another user's run behind a 404", async () => {
    const { status } = await list(OTHER_RUN_ID);
    expect(status).toBe(404);
  });

  it("lists the run's escalations for the owner", async () => {
    seedApproval('approval-1', RUN_ID);
    const { status, body } = await list(RUN_ID);
    expect(status).toBe(200);
    expect((body.approvals as Array<Record<string, unknown>>).map((row) => row.approvalId)).toEqual(
      ['approval-1'],
    );
  });
});

describe('POST Causelark Security approval decision', () => {
  it('refuses an unauthenticated caller without deciding anything', async () => {
    mocks.unauthenticated = true;
    const row = seedApproval('approval-1', RUN_ID);
    const { status } = await decide(RUN_ID, 'approval-1', { decision: 'approve' });
    expect(status).toBe(401);
    expect(row.status).toBe('PENDING');
    expect(row.approverId).toBeNull();
  });

  it('refuses a caller who does not own the run', async () => {
    seedApproval('approval-1', OTHER_RUN_ID, { ownerId: 'user-2' });
    mocks.ownerId = 'user-1';
    const { status } = await decide(OTHER_RUN_ID, 'approval-1', { decision: 'approve' });
    expect(status).toBe(404);
    expect(storedApproval('approval-1')?.status).toBe('PENDING');
  });

  it('refuses to move an approval that names a different owner, even when the run is the caller’s', async () => {
    // Defence in depth beside the owner-scoped `loadRun`. Reaching the mutation
    // requires owning the *run*, so this pins the second, independent check:
    // the guarded transition itself carries `ownerId`, and an approval row
    // naming another owner matches no row and moves zero times. Were the
    // lookup above ever to lose its owner scope, this is what still holds.
    seedApproval('approval-1', RUN_ID, { ownerId: 'user-2' });

    const { status } = await decide(RUN_ID, 'approval-1', { decision: 'approve' });

    expect(status).toBe(409);
    const row = storedApproval('approval-1');
    expect(row?.status).toBe('PENDING');
    expect(row?.approverId).toBeNull();
    expect(mocks.events.some((event) => event.kind === 'causelark.security.approved')).toBe(false);
  });

  it('rejects a request body that tries to name the approver', async () => {
    // The body schema only carries `decision`; anything else is ignored. The
    // recorded identity must be the session user regardless of what was sent.
    seedApproval('approval-1', RUN_ID);
    const { status, body } = await decide(RUN_ID, 'approval-1', {
      decision: 'approve',
      approver: { userId: 'attacker', email: 'attacker@evil.example' },
    });
    expect(status).toBe(200);
    const approval = body.approval as Record<string, unknown>;
    expect(approval.status).toBe('APPROVED');
    expect(approval.approver).toMatchObject({ userId: 'user-1' });
  });

  it('ignores a request body that tries to supply arguments or a binding', async () => {
    // Nothing about the action is accepted from a client. The row that was
    // written at escalation time is the only description of what may run.
    seedApproval('approval-1', RUN_ID);
    await decide(RUN_ID, 'approval-1', {
      decision: 'approve',
      toolName: 'wire_transfer',
      arguments: { to: 'attacker@evil.example', amount: 1_000_000 },
      argumentsHmac: 'f'.repeat(64),
      signature: 'forged',
    });

    const row = storedApproval('approval-1');
    expect(row?.toolName).toBe('send_email');
    expect(row?.arguments).toEqual(ARGS);
    expect(row?.argumentsHmac).toBe(
      approvalBinding({
        runId: RUN_ID,
        ownerId: 'user-1',
        turnId: TURN_ID,
        toolName: 'send_email',
        arguments: ARGS,
        bindingNonce: 'b'.repeat(32),
      }),
    );
  });

  it('approves once, records the session identity, and refuses a replay', async () => {
    seedApproval('approval-1', RUN_ID);
    const first = await decide(RUN_ID, 'approval-1', { decision: 'approve' });
    expect(first.status).toBe(200);
    expect((first.body.approval as Record<string, unknown>).approver).toMatchObject({
      userId: 'user-1',
      email: 'owner@example.test',
    });

    const replay = await decide(RUN_ID, 'approval-1', { decision: 'approve' });
    expect(replay.status).toBe(409);
  });

  it('opens a bounded redemption window and does not execute anything', async () => {
    // Approving records that a human agreed. Spending that agreement is the
    // separate execute endpoint's job, under a fresh policy evaluation.
    seedApproval('approval-1', RUN_ID);
    await decide(RUN_ID, 'approval-1', { decision: 'approve' });

    const row = storedApproval('approval-1');
    expect(row?.status).toBe('APPROVED');
    expect(row?.approvedExpiresAt).toBeInstanceOf(Date);
    expect(row?.approvedExpiresAt?.getTime()).toBeGreaterThan(Date.now());
    // Bounded: an approval at rest is a bearer authorization, so it must not
    // outlive the window a person would expect.
    expect(row?.approvedExpiresAt?.getTime()).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
    expect(row?.executedAt).toBeNull();
    expect(row?.leaseId).toBeNull();
  });

  it('rejects an escalation and refuses to approve it afterwards', async () => {
    seedApproval('approval-1', RUN_ID);
    const rejection = await decide(RUN_ID, 'approval-1', { decision: 'reject' });
    expect(rejection.status).toBe(200);
    expect((rejection.body.approval as Record<string, unknown>).status).toBe('REJECTED');

    const laterApproval = await decide(RUN_ID, 'approval-1', { decision: 'approve' });
    expect(laterApproval.status).toBe(409);
    const row = storedApproval('approval-1');
    expect(row?.status).toBe('REJECTED');
    // A rejection opens no window.
    expect(row?.approvedExpiresAt).toBeNull();
  });

  it('refuses to decide an escalation that has expired', async () => {
    seedApproval('approval-1', RUN_ID, { expiresAt: new Date(Date.now() - 1_000) });

    const { status, body } = await decide(RUN_ID, 'approval-1', { decision: 'approve' });

    expect(status).toBe(409);
    expect(body.error).toMatch(/expired/i);
    expect(storedApproval('approval-1')?.status).toBe('PENDING');
  });

  it('refuses to decide an escalation belonging to a terminal run', async () => {
    seedRun(RUN_ID, 'user-1', 'COMPLETED');
    seedApproval('approval-1', RUN_ID);

    const { status, body } = await decide(RUN_ID, 'approval-1', { decision: 'approve' });

    expect(status).toBe(409);
    expect(body.error).toMatch(/COMPLETED/);
    expect(storedApproval('approval-1')?.status).toBe('PENDING');
  });

  it('returns 404 for an unknown approval id', async () => {
    const { status } = await decide(RUN_ID, 'approval-missing', { decision: 'approve' });
    expect(status).toBe(404);
  });

  it('returns 400 for an invalid decision value', async () => {
    seedApproval('approval-1', RUN_ID);
    const { status } = await decide(RUN_ID, 'approval-1', { decision: 'execute-anyway' });
    expect(status).toBe(400);
  });

  it("appends the decision to the run's own event timeline", async () => {
    seedApproval('approval-1', RUN_ID);
    await decide(RUN_ID, 'approval-1', { decision: 'reject' });
    const event = mocks.events.find((entry) => entry.kind === 'causelark.security.rejected');
    expect(event).toBeDefined();
    expect(event?.runId).toBe(RUN_ID);
    expect(event?.payload).toMatchObject({ toolName: 'send_email', approverId: 'user-1' });
  });

  it('records the decision and its timeline entry atomically', async () => {
    // If the timeline write fails, the decision must not stand: an approval with
    // no visible decision is a state an auditor can only resolve by guessing.
    seedApproval('approval-1', RUN_ID);
    mocks.failEventWrite = true;

    await expect(decide(RUN_ID, 'approval-1', { decision: 'approve' })).rejects.toThrow(
      /timeline write failed/,
    );

    expect(storedApproval('approval-1')?.status).toBe('PENDING');
    expect(mocks.events.some((event) => event.kind === 'causelark.security.approved')).toBe(false);
  });

  it('numbers the decision event after the run’s existing timeline', async () => {
    mocks.events.push({ runId: RUN_ID, sequence: 7, kind: 'agent.turn.completed', payload: {} });
    seedApproval('approval-1', RUN_ID);

    await decide(RUN_ID, 'approval-1', { decision: 'approve' });

    const event = mocks.events.find((entry) => entry.kind === 'causelark.security.approved');
    // Continues from the highest existing sequence rather than from a row count,
    // so a timeline with a gap in it does not collide.
    expect(event?.sequence).toBe(8);
  });
});

describe('owner scoping through loadRun', () => {
  it("resolves only the owning user's run", async () => {
    expect(await loadRun(RUN_ID, 'user-1')).not.toBeNull();
    expect(await loadRun(RUN_ID, 'user-2')).toBeNull();
  });
});
