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

import { beforeEach, describe, expect, it, vi } from 'vitest';

interface ApprovalRow {
  id: string;
  runId: string;
  toolName: string;
  arguments: unknown;
  signature: string;
  riskScore: number;
  riskLevel: string;
  reasons: unknown;
  status: string;
  approverId: string | null;
  approverEmail: string | null;
  decidedAt: Date | null;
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
  runs: new Map<string, RunRow>(),
  approvals: [] as ApprovalRow[],
  events: [] as Array<{ runId: string; sequence: number; kind: string; payload: unknown }>,
  clock: 0,
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/require-auth', () => ({
  requireAuth: async () => {
    if (mocks.unauthenticated) throw Response.json({ error: 'Unauthorized' }, { status: 401 });
    return { id: mocks.ownerId, email: 'owner@example.test', name: 'Owner', role: 'user' };
  },
}));

vi.mock('@/lib/db', () => {
  const client = {
    sentinelApproval: {
      async findFirst(args: { where: Record<string, unknown> }) {
        return (
          mocks.approvals.find(
            (row) =>
              row.id === args.where.id &&
              row.runId === args.where.runId &&
              (args.where.status === undefined || row.status === args.where.status),
          ) ?? null
        );
      },
      async findMany(args: { where: Record<string, unknown> }) {
        return mocks.approvals.filter((row) => row.runId === args.where.runId);
      },
      async updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }) {
        let count = 0;
        for (const row of mocks.approvals) {
          if (
            row.id === args.where.id &&
            row.runId === args.where.runId &&
            row.status === args.where.status
          ) {
            Object.assign(row, args.data);
            count += 1;
          }
        }
        return { count };
      },
    },
    // loadRun reads the run with its relations; owner scoping is the where
    // clause, which is what the routes depend on.
    simulationRun: {
      async findFirst(args: { where: Record<string, unknown> }) {
        const run = mocks.runs.get(String(args.where.id));
        if (!run || run.ownerId !== args.where.ownerId) return null;
        return {
          ...run,
          actions: [],
          events: [],
          toolCalls: [],
        };
      },
    },
    simulationEvent: {
      async count(args: { where: { runId: string } }) {
        return mocks.events.filter((event) => event.runId === args.where.runId).length;
      },
      async create(args: {
        data: { runId: string; sequence: number; kind: string; payload: unknown };
      }) {
        const row = { ...args.data };
        mocks.events.push(row);
        return row;
      },
    },
    async $transaction<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
      return work(client);
    },
  };
  return { prisma: client };
});

import { POST as decideApproval } from '@/app/api/simulations/runs/[runId]/sentinel/approvals/[approvalId]/route';
import { GET as listApprovals } from '@/app/api/simulations/runs/[runId]/sentinel/approvals/route';
import { createInitialSimulationState, DEFAULT_CONFIGURATION } from '@/lib/business/simulation';
import { loadRun } from '@/lib/business/simulation-persistence';

const BASE = 'http://localhost/api';
const RUN_ID = 'run-1';
const OTHER_RUN_ID = 'run-2';

function seedRun(id: string, ownerId: string) {
  const state = createInitialSimulationState('resource-routing', 'complete-delivery', 9182);
  mocks.runs.set(id, {
    id,
    ownerId,
    environmentKey: 'resource-routing',
    objectiveKey: 'complete-delivery',
    seed: 9182,
    status: 'RUNNING',
    agentStatus: 'WAITING',
    step: 0,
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
  const row: ApprovalRow = {
    id,
    runId,
    toolName: 'send_email',
    arguments: { to: 'ops@corp.example', subject: 'quote', body: 'comparison' },
    signature: 'sig-1',
    riskScore: 30,
    riskLevel: 'MEDIUM',
    reasons: ['requires approval'],
    status: 'PENDING',
    approverId: null,
    approverEmail: null,
    decidedAt: null,
    createdAt: new Date(Date.UTC(2026, 0, 1)),
    ...overrides,
  };
  mocks.approvals.push(row);
  return row;
}

beforeEach(() => {
  mocks.unauthenticated = false;
  mocks.ownerId = 'user-1';
  mocks.runs = new Map();
  mocks.approvals = [];
  mocks.events = [];
  mocks.clock = 0;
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

describe('GET sentinel approvals', () => {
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

describe('POST sentinel approval decision', () => {
  it('refuses an unauthenticated caller without deciding anything', async () => {
    mocks.unauthenticated = true;
    const row = seedApproval('approval-1', RUN_ID);
    const { status } = await decide(RUN_ID, 'approval-1', { decision: 'approve' });
    expect(status).toBe(401);
    expect(row.status).toBe('PENDING');
    expect(row.approverId).toBeNull();
  });

  it('refuses a caller who does not own the run', async () => {
    seedApproval('approval-1', OTHER_RUN_ID);
    mocks.ownerId = 'user-1';
    const { status } = await decide(OTHER_RUN_ID, 'approval-1', { decision: 'approve' });
    expect(status).toBe(404);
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

  it('rejects an escalation and refuses to approve it afterwards', async () => {
    seedApproval('approval-1', RUN_ID);
    const rejection = await decide(RUN_ID, 'approval-1', { decision: 'reject' });
    expect(rejection.status).toBe(200);
    expect((rejection.body.approval as Record<string, unknown>).status).toBe('REJECTED');

    const laterApproval = await decide(RUN_ID, 'approval-1', { decision: 'approve' });
    expect(laterApproval.status).toBe(409);
    const row = mocks.approvals.find((entry) => entry.id === 'approval-1');
    expect(row?.status).toBe('REJECTED');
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
    const event = mocks.events.find((entry) => entry.kind === 'sentinel.rejected');
    expect(event).toBeDefined();
    expect(event?.runId).toBe(RUN_ID);
    expect(event?.payload).toMatchObject({ toolName: 'send_email', approverId: 'user-1' });
  });
});

describe('owner scoping through loadRun', () => {
  it("resolves only the owning user's run", async () => {
    expect(await loadRun(RUN_ID, 'user-1')).not.toBeNull();
    expect(await loadRun(RUN_ID, 'user-2')).toBeNull();
  });
});
