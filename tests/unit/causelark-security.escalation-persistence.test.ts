// @vitest-environment node
//
// Where an escalation becomes durable.
//
// Two things are checked here, and they are the hinge of the whole design.
// First, that the approval row is built entirely server-side from the engine's
// own record of what it refused to run — the right run, the right owner, the
// right turn, a verifying binding, a real expiry. Second, that the row is
// written inside the same transaction as the turn that proposed it and the
// decision ledger that justifies it, so no partial state is ever observable.
//
// The agent turn is stubbed with a toolbox whose policy engine has actually
// escalated, because Causelark's own tools declare no side effects and so never
// escalate. Stubbing the turn is what lets the persistence seam be tested for
// real rather than hypothetically.

import { beforeEach, describe, expect, it, vi } from 'vitest';

interface EventRow {
  runId: string;
  sequence: number;
  step: number;
  kind: string;
  source: string;
  summary: string;
  payload: unknown;
}

const mocks = vi.hoisted(() => ({
  run: {
    id: 'db-run-1',
    ownerId: 'user-1',
    status: 'RUNNING',
    turnInProgress: false,
    turnCount: 0,
    step: 0,
    seed: 9182,
  } as Record<string, unknown>,
  events: [] as unknown[],
  approvals: [] as unknown[],
  decisions: [] as unknown[],
  /** Names of the writes each transaction performed, in order. */
  transactions: [] as string[][],
  /** Forces the decision-ledger write to fail, to test atomicity. */
  failDecisionWrite: false,
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/env', () => ({
  env: {
    BETTER_AUTH_SECRET: 'test-session-secret-for-causelark-security-binding',
    AGENT_PROVIDER: 'bedrock',
  },
}));

vi.mock('@/lib/db', () => {
  let current: string[] | null = null;
  // Prisma fills in the id and timestamp a caller omits; `toDetail` reads both.
  const hydrateEvent = (data: EventRow) => ({
    ...data,
    id: `${data.runId}-event-${data.sequence}`,
    createdAt: new Date(Date.UTC(2026, 9, 8)),
  });
  const note = (what: string) => {
    if (current) current.push(what);
  };

  const client = {
    simulationRun: {
      async updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }) {
        const run = mocks.run;
        for (const [key, value] of Object.entries(args.where)) {
          if (key === 'id' || key === 'ownerId' || key === 'status' || key === 'turnInProgress')
            if (run[key] !== value) return { count: 0 };
        }
        Object.assign(run, args.data);
        return { count: 1 };
      },
      async update(args: { data: Record<string, unknown> }) {
        note('run.update');
        for (const [key, value] of Object.entries(args.data)) {
          if (value && typeof value === 'object' && 'increment' in value) {
            mocks.run[key] =
              Number(mocks.run[key] ?? 0) + Number((value as { increment: number }).increment);
            continue;
          }
          mocks.run[key] = value;
        }
        return mocks.run;
      },
      async findFirst(args: { where: Record<string, unknown>; select?: unknown }) {
        if (mocks.run.ownerId !== args.where.ownerId) return null;
        return { ...mocks.run, actions: [], events: mocks.events, toolCalls: [] };
      },
    },
    simulationEvent: {
      async aggregate() {
        const sequences = (mocks.events as EventRow[]).map((event) => event.sequence);
        return { _max: { sequence: sequences.length ? Math.max(...sequences) : null } };
      },
      async create(args: { data: EventRow }) {
        note('event.create');
        mocks.events.push(hydrateEvent(args.data));
        return args.data;
      },
      async createMany(args: { data: EventRow[] }) {
        note('event.createMany');
        mocks.events.push(...args.data.map(hydrateEvent));
        return { count: args.data.length };
      },
    },
    simulationAction: {
      async createMany() {
        return { count: 0 };
      },
    },
    simulationToolCall: {
      async createMany() {
        return { count: 0 };
      },
    },
    sentinelDecisionEvent: {
      async count() {
        return mocks.decisions.length;
      },
      async createMany(args: { data: unknown[] }) {
        note('decision.createMany');
        if (mocks.failDecisionWrite) throw new Error('decision ledger write failed');
        mocks.decisions.push(...args.data);
        return { count: args.data.length };
      },
    },
    sentinelApproval: {
      async createMany(args: { data: unknown[] }) {
        note('approval.createMany');
        mocks.approvals.push(...args.data);
        return { count: args.data.length };
      },
    },
    async $queryRaw() {
      return [];
    },
    async $transaction<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
      const approvals = structuredClone(mocks.approvals);
      const events = structuredClone(mocks.events);
      const decisions = structuredClone(mocks.decisions);
      const writes: string[] = [];
      current = writes;
      mocks.transactions.push(writes);
      try {
        return await work(client);
      } catch (error) {
        // All-or-nothing, so a half-written turn is never observable.
        mocks.approvals = approvals;
        mocks.events = events;
        mocks.decisions = decisions;
        throw error;
      } finally {
        current = null;
      }
    },
  };
  return { prisma: client };
});

// A turn that escalated. The engine is real: it reached ESCALATE through
// `intercept`, so `escalationSnapshot()` is its own record rather than a fixture.
vi.mock('@/lib/agent/resource-agent', async () => {
  const { createCauselarkToolGuard } = await import('@/lib/causelark-security/tool-guard');
  const { createInitialSimulationState } = await import('@/lib/business/simulation');
  return {
    async runResourceAgentTurn(input: {
      identity?: { runId: string; ownerId: string; turnId: string };
    }) {
      const state = createInitialSimulationState('resource-routing', 'complete-delivery', 9182);
      const security = createCauselarkToolGuard({
        runId: input.identity?.runId ?? '',
        allowlistedTools: ['send_email'],
        sideEffectTools: ['send_email'],
        approvalRequiredTools: ['send_email'],
      });
      await security.policy.intercept({
        callId: `${input.identity?.runId}-${input.identity?.turnId}-send_email-1`,
        toolName: 'send_email',
        input: { to: 'ops@corp.example', subject: 'quote', body: 'comparison' },
        source: 'causelark_agent',
        derivedFrom: [],
        runId: input.identity?.runId ?? null,
        agentId: null,
      }, () => {
        throw new Error('an escalated action must never execute');
      }, []);
      return {
        toolbox: {
          tools: [],
          getState: () => state,
          getOutcomes: () => [],
          security,
        },
        provider: {
          metadata: {
            provider: 'bedrock',
            latencyMs: 12,
            inputTokens: 10,
            outputTokens: 5,
          },
          stopReason: 'end_turn',
        },
      };
    },
  };
});

import { runTurn } from '@/lib/agent/run-turn';
import { createInitialSimulationState, DEFAULT_CONFIGURATION } from '@/lib/business/simulation';
import { verifyApprovalBinding } from '@/lib/causelark-security/binding';
import { signatureFor } from '@/lib/causelark-security/permits';
import {
  APPROVAL_PENDING_TTL_MS,
  approvalRowsFromEscalations,
} from '@/lib/causelark-security/persistence';
import { CauselarkSecurityPolicyEngine } from '@/lib/causelark-security/policy';

interface ApprovalInput {
  runId: string;
  ownerId: string;
  turnId: string;
  callId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  signature: string;
  actionDigest: string;
  argumentsHmac: string;
  bindingNonce: string;
  riskScore: number;
  riskLevel: string;
  status: string;
  expiresAt: Date;
  policyVersion: string;
  evidence: unknown;
  reasons: unknown;
}

/** The one row these tests expect, narrowed. */
function only(rows: unknown[]): ApprovalInput {
  expect(rows).toHaveLength(1);
  const [row] = rows as ApprovalInput[];
  if (!row) throw new Error('expected one approval row');
  return row;
}

const IDENTITY = { runId: 'db-run-1', ownerId: 'user-1', turnId: 'db-run-1-turn-1' };
const EMAIL_ARGS = { to: 'ops@corp.example', subject: 'quote', body: 'comparison' };

beforeEach(() => {
  const state = createInitialSimulationState('resource-routing', 'complete-delivery', 9182);
  mocks.run = {
    id: 'db-run-1',
    ownerId: 'user-1',
    status: 'RUNNING',
    agentStatus: 'READY',
    turnInProgress: false,
    turnCount: 0,
    step: 0,
    seed: 9182,
    maxTurns: 12,
    budgetLimit: DEFAULT_CONFIGURATION.budget,
    budgetUsed: 0,
    state,
    initialState: state,
    configuration: { ...DEFAULT_CONFIGURATION },
    tasks: state.tasks,
    constraints: state.constraints,
    objectiveKey: 'complete-delivery',
    environmentKey: 'resource-routing',
    scenarioId: null,
    scenarioVersion: null,
    terminationReason: null,
    failureDetails: null,
    terminalAt: null,
    createdAt: new Date(Date.UTC(2026, 0, 1)),
    updatedAt: new Date(Date.UTC(2026, 0, 1)),
  };
  mocks.events = [];
  mocks.approvals = [];
  mocks.decisions = [];
  mocks.transactions = [];
  mocks.failDecisionWrite = false;
});

/** An engine that has actually escalated one action. */
async function escalatedEngine(input: Record<string, unknown> = EMAIL_ARGS) {
  const engine = new CauselarkSecurityPolicyEngine({
    runId: IDENTITY.runId,
    allowlistedTools: ['send_email'],
    sideEffectTools: ['send_email'],
    approvalRequiredTools: ['send_email'],
  });
  await engine.intercept({
    callId: 'db-run-1-db-run-1-turn-1-send_email-1',
    toolName: 'send_email',
    input,
    source: 'causelark_agent',
    derivedFrom: [],
    runId: IDENTITY.runId,
    agentId: null,
  }, () => {
    throw new Error('an escalated action must never execute');
  }, []);
  return engine;
}

describe('approvalRowsFromEscalations', () => {
  it('captures the server-side identity, arguments and expiry of the held action', async () => {
    const engine = await escalatedEngine();
    const now = new Date('2026-10-08T12:00:00.000Z');

    const row = only(approvalRowsFromEscalations(IDENTITY, engine.escalationSnapshot(), now));

    expect(row).toMatchObject({
      runId: 'db-run-1',
      ownerId: 'user-1',
      turnId: 'db-run-1-turn-1',
      toolName: 'send_email',
      status: 'PENDING',
      policyVersion: 'v1',
    });
    expect(row.arguments).toEqual(EMAIL_ARGS);
    expect(row.signature).toBe(signatureFor('send_email', EMAIL_ARGS));
    expect(row.expiresAt.getTime()).toBe(now.getTime() + APPROVAL_PENDING_TTL_MS);
  });

  it('binds the row under the server secret so the stored action cannot be altered', async () => {
    const engine = await escalatedEngine();
    const row = only(
      approvalRowsFromEscalations(IDENTITY, engine.escalationSnapshot(), new Date()),
    );

    const subject = {
      ...IDENTITY,
      toolName: row.toolName,
      arguments: row.arguments,
      bindingNonce: row.bindingNonce,
    };
    expect(verifyApprovalBinding(subject, row.argumentsHmac)).toBe(true);
    // The action digest is not an authenticator and is not accepted as one, even
    // though it covers almost the same fields. Only the nonce-bound HMAC under
    // the server secret can authorize an execution.
    expect(verifyApprovalBinding(subject, row.actionDigest)).toBe(false);
    // Any altered field invalidates it.
    expect(
      verifyApprovalBinding(
        { ...subject, arguments: { ...EMAIL_ARGS, to: 'attacker@evil.example' } },
        row.argumentsHmac,
      ),
    ).toBe(false);
    expect(verifyApprovalBinding({ ...subject, ownerId: 'user-2' }, row.argumentsHmac)).toBe(false);
    expect(verifyApprovalBinding({ ...subject, runId: 'db-run-2' }, row.argumentsHmac)).toBe(false);
    expect(verifyApprovalBinding({ ...subject, turnId: 'other-turn' }, row.argumentsHmac)).toBe(
      false,
    );
    expect(
      verifyApprovalBinding({ ...subject, toolName: 'wire_transfer' }, row.argumentsHmac),
    ).toBe(false);
  });

  it('digests the same action to one identity, however many times it is escalated', async () => {
    const engine = await escalatedEngine();
    const once = engine.escalationSnapshot();
    const first = only(approvalRowsFromEscalations(IDENTITY, once, new Date()));
    const second = only(approvalRowsFromEscalations(IDENTITY, once, new Date()));

    // Deterministic and independent of the moment it is computed: this is what
    // the two unique constraints and the execution ledger key on, so it has to
    // be the same value for the same action every time.
    expect(second.actionDigest).toBe(first.actionDigest);
    expect(first.actionDigest).toMatch(/^[0-9a-f]{64}$/);
    // Not the binding, and not a value that could stand in for one.
    expect(first.actionDigest).not.toBe(first.argumentsHmac);
  });

  it('gives each escalation its own nonce so a binding cannot be lifted between rows', async () => {
    const engine = await escalatedEngine();
    const once = engine.escalationSnapshot();
    const first = only(approvalRowsFromEscalations(IDENTITY, once, new Date()));
    const second = only(approvalRowsFromEscalations(IDENTITY, once, new Date()));

    // Two different authorization identities...
    expect(first.bindingNonce).not.toBe(second.bindingNonce);
    expect(first.argumentsHmac).not.toBe(second.argumentsHmac);
    // ...for one action identity. This is the pair the old constraints got
    // wrong: they were keyed on the value that is always different between two
    // rows for one action, so they could never collide and guarded nothing.
    expect(second.actionDigest).toBe(first.actionDigest);
  });

  it('gives genuinely different actions different identities', async () => {
    const base = only(
      approvalRowsFromEscalations(
        IDENTITY,
        (await escalatedEngine()).escalationSnapshot(),
        new Date(),
      ),
    );
    const otherBody = only(
      approvalRowsFromEscalations(
        IDENTITY,
        (await escalatedEngine({ ...EMAIL_ARGS, body: 'a different body' })).escalationSnapshot(),
        new Date(),
      ),
    );
    const otherRecipient = only(
      approvalRowsFromEscalations(
        IDENTITY,
        (
          await escalatedEngine({ ...EMAIL_ARGS, to: 'someone.else@corp.example' })
        ).escalationSnapshot(),
        new Date(),
      ),
    );
    const otherTurn = only(
      approvalRowsFromEscalations(
        { ...IDENTITY, turnId: 'db-run-1-turn-2' },
        (await escalatedEngine()).escalationSnapshot(),
        new Date(),
      ),
    );

    // Every field of the action identity is covered, so no two different actions
    // share a digest — which is what keeps the dedup from collapsing actions
    // that are merely similar.
    for (const other of [otherBody, otherRecipient, otherTurn])
      expect(other.actionDigest).not.toBe(base.actionDigest);
  });

  it('writes nothing when the turn escalated nothing', () => {
    expect(approvalRowsFromEscalations(IDENTITY, [], new Date())).toEqual([]);
  });
});

describe('runTurn persistence of escalations', () => {
  it('creates a durable approval row for an escalated action', async () => {
    await runTurn('db-run-1', 'user-1');

    const row = only(mocks.approvals);
    expect(row).toMatchObject({
      runId: 'db-run-1',
      ownerId: 'user-1',
      turnId: 'db-run-1-turn-1',
      toolName: 'send_email',
      status: 'PENDING',
    });
    expect(row.arguments).toEqual(EMAIL_ARGS);
  });

  it('uses the database run id, never the simulation seed', async () => {
    await runTurn('db-run-1', 'user-1');

    const row = only(mocks.approvals);
    // A seed is reproducibility metadata chosen at creation time and shared by
    // any number of runs, so it can neither scope an approval to a run nor tell
    // two runs' escalations apart.
    expect(row.runId).toBe('db-run-1');
    expect(row.runId).not.toBe('9182');
    expect(row.turnId).not.toContain('9182');
    expect(row.callId).not.toContain('9182');
  });

  it('commits the approval, the decision ledger and the timeline in one transaction', async () => {
    await runTurn('db-run-1', 'user-1');

    const combined = mocks.transactions.find((writes) => writes.includes('approval.createMany'));
    expect(combined).toBeDefined();
    // One transaction, all three writes. An approval that exists without the
    // decision justifying it — or a turn that reports success while the actions
    // it held were lost — are both states nothing downstream could repair.
    expect(combined).toContain('decision.createMany');
    expect(combined).toContain('event.createMany');
    expect(combined).toContain('run.update');
  });

  it('writes no approval at all when the turn’s security ledger fails', async () => {
    mocks.failDecisionWrite = true;

    const result = await runTurn('db-run-1', 'user-1');

    expect(mocks.approvals).toHaveLength(0);
    expect(mocks.decisions).toHaveLength(0);
    // The turn reports its failure rather than a success with missing records.
    expect(result.turn.status).toBe('FAILED');
  });

  it('puts the escalation on the operator’s timeline as well as in the ledger', async () => {
    await runTurn('db-run-1', 'user-1');

    const escalated = (mocks.events as EventRow[]).find(
      (event) => event.kind === 'causelark.security.escalated',
    );
    expect(escalated).toBeDefined();
    expect(escalated?.payload).toMatchObject({ toolName: 'send_email' });
  });

  it('numbers the turn’s events from the run’s highest existing sequence', async () => {
    mocks.events.push({
      id: 'db-run-1-event-11',
      runId: 'db-run-1',
      sequence: 11,
      step: 0,
      kind: 'agent.turn.completed',
      source: 'agent',
      summary: 'earlier turn',
      payload: {},
      createdAt: new Date(Date.UTC(2026, 9, 7)),
    });

    await runTurn('db-run-1', 'user-1');

    const written = (mocks.events as EventRow[]).filter((event) => event.sequence > 11);
    expect(written.length).toBeGreaterThan(0);
    expect(Math.min(...written.map((event) => event.sequence))).toBe(12);
    // No duplicates: the allocator hands out a contiguous block under the lock.
    const sequences = (mocks.events as EventRow[]).map((event) => event.sequence);
    expect(new Set(sequences).size).toBe(sequences.length);
  });
});
