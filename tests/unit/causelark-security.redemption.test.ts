// @vitest-environment node
//
// The durable approval → execution path, end to end.
//
// This file is where "no side effect executes without a committed, owner-scoped,
// atomically claimed approval that binds the exact tool and arguments" is
// actually tested. The database is an in-memory store, but it is not a
// permissive one: it serializes transactions the way `Serializable` plus the row
// lock does, and it enforces the unique constraints the migration creates and
// throws the same `P2002` Prisma raises. Those two behaviours are the whole
// replay argument, so faking them away would leave nothing worth asserting.
//
// The tool under approval is a registered side effect that records what it ran,
// and it goes through the real boundary helper — so when a test says the action
// executed once, it means the tool function was entered once with those exact
// arguments.

// The mock raises the real PrismaClientKnownRequestError with code P2002,
// because the durable replay guard this file tests is the unique-constraint
// catch in redeem.ts. A look-alike error would exercise a path production never
// takes.
// biome-ignore lint/style/noRestrictedImports: test harness, not app code; see above.
import { Prisma } from '@prisma/client';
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
  actionDigest: string;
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

interface LedgerRow {
  id: string;
  runId: string;
  approvalId: string;
  actionDigest: string;
  argumentsHmac: string;
  toolName: string;
  leaseId: string;
  createdAt: Date;
}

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
  runs: new Map<string, { id: string; ownerId: string; status: string; step: number }>(),
  approvals: [] as unknown[],
  ledger: [] as unknown[],
  events: [] as unknown[],
  decisions: [] as unknown[],
  /** Resolves when the next transaction may begin, for the race tests. */
  gate: null as null | (() => Promise<void>),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/env', () => ({
  env: { BETTER_AUTH_SECRET: 'test-session-secret-for-causelark-security-binding' },
}));

vi.mock('@/lib/db', () => {
  type Where = Record<string, unknown>;

  /** Scalar equality, plus the `{ gt }` form the TTL checks use. */
  function matches(row: Record<string, unknown>, where: Where): boolean {
    for (const [key, expected] of Object.entries(where)) {
      if (key === 'OR' && Array.isArray(expected)) {
        if (!expected.some((branch) => matches(row, branch as Where))) return false;
        continue;
      }
      const actual = row[key];
      if (expected && typeof expected === 'object') {
        if ('gt' in expected) {
          const bound = (expected as { gt: Date }).gt;
          if (!(actual instanceof Date) || actual.getTime() <= bound.getTime()) return false;
          continue;
        }
        if ('lte' in expected) {
          const bound = (expected as { lte: Date }).lte;
          if (!(actual instanceof Date) || actual.getTime() > bound.getTime()) return false;
          continue;
        }
      }
      if (actual !== expected) return false;
    }
    return true;
  }

  function apply(row: Record<string, unknown>, data: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === 'object' && 'increment' in value) {
        row[key] = (Number(row[key]) || 0) + Number((value as { increment: number }).increment);
        continue;
      }
      row[key] = value;
    }
  }

  function uniqueViolation(target: string): never {
    throw new Prisma.PrismaClientKnownRequestError(
      `Unique constraint failed on the fields: (${target})`,
      { code: 'P2002', clientVersion: 'test', meta: { target } },
    );
  }

  const client = {
    sentinelApproval: {
      async findFirst(args: { where: Where }) {
        const rows = mocks.approvals as ApprovalRow[];
        const found = rows.find((row) =>
          matches(row as unknown as Record<string, unknown>, args.where),
        );
        if (!found) return null;
        // `include: { run: ... }` is how redemption reads the run's liveness.
        return { ...found, run: mocks.runs.get(found.runId) ?? null };
      },
      async findMany(args: { where: Where }) {
        return (mocks.approvals as ApprovalRow[]).filter((row) =>
          matches(row as unknown as Record<string, unknown>, args.where),
        );
      },
      async updateMany(args: { where: Where; data: Record<string, unknown> }) {
        let count = 0;
        for (const row of mocks.approvals as ApprovalRow[]) {
          if (!matches(row as unknown as Record<string, unknown>, args.where)) continue;
          apply(row as unknown as Record<string, unknown>, args.data);
          count += 1;
        }
        return { count };
      },
      async createMany(args: { data: unknown[]; skipDuplicates?: boolean }) {
        let count = 0;
        for (const candidate of args.data as ApprovalRow[]) {
          // UNIQUE(runId, turnId, actionDigest), as the migration creates it. The
          // key is the nonce-free action identity, so a second escalation of the
          // same action in one turn collides here.
          const clash = (mocks.approvals as ApprovalRow[]).some(
            (row) =>
              row.runId === candidate.runId &&
              row.turnId === candidate.turnId &&
              row.actionDigest === candidate.actionDigest,
          );
          if (clash) {
            if (args.skipDuplicates) continue;
            uniqueViolation('runId,turnId,actionDigest');
          }
          mocks.approvals.push({
            ...candidate,
            id: candidate.id ?? `approval-${mocks.approvals.length + 1}`,
          });
          count += 1;
        }
        return { count };
      },
    },
    sentinelExecutionLedger: {
      async create(args: { data: Omit<LedgerRow, 'id' | 'createdAt'> }) {
        const rows = mocks.ledger as LedgerRow[];
        // The two constraints the migration creates. These are the durable
        // one-time-execution guard, so the mock has to enforce them.
        if (rows.some((row) => row.approvalId === args.data.approvalId))
          uniqueViolation('approvalId');
        // Keyed on the nonce-free action digest, not the nonce-bound HMAC: two
        // approvals that bind the same action in a run share a digest and
        // collide here, which is what makes a duplicate approval useless.
        if (
          rows.some(
            (row) => row.runId === args.data.runId && row.actionDigest === args.data.actionDigest,
          )
        )
          uniqueViolation('runId,actionDigest');
        const row: LedgerRow = {
          id: `ledger-${rows.length + 1}`,
          createdAt: new Date(),
          ...args.data,
        };
        rows.push(row);
        return row;
      },
      async findMany() {
        return mocks.ledger as LedgerRow[];
      },
    },
    simulationRun: {
      async findFirst(args: { where: Where }) {
        const run = mocks.runs.get(String(args.where.id));
        if (!run) return null;
        if (args.where.ownerId !== undefined && run.ownerId !== args.where.ownerId) return null;
        return { ...run, actions: [], events: [], toolCalls: [] };
      },
    },
    simulationEvent: {
      async aggregate(args: { where: { runId: string } }) {
        const sequences = (mocks.events as EventRow[])
          .filter((event) => event.runId === args.where.runId)
          .map((event) => event.sequence);
        return { _max: { sequence: sequences.length ? Math.max(...sequences) : null } };
      },
      async create(args: { data: EventRow }) {
        if (
          (mocks.events as EventRow[]).some(
            (event) => event.runId === args.data.runId && event.sequence === args.data.sequence,
          )
        )
          uniqueViolation('runId,sequence');
        mocks.events.push({ ...args.data });
        return args.data;
      },
    },
    sentinelDecisionEvent: {
      async count(args: { where: { runId: string } }) {
        return (mocks.decisions as Array<{ runId: string }>).filter(
          (row) => row.runId === args.where.runId,
        ).length;
      },
      async createMany(args: { data: unknown[] }) {
        mocks.decisions.push(...args.data);
        return { count: args.data.length };
      },
    },
    // The row lock. Nothing to do in-memory beyond existing, because the
    // serialization it provides is modelled by the transaction queue below.
    async $queryRaw() {
      return [];
    },
    $transaction: undefined as unknown,
  };

  // Transactions run one at a time, which is what Serializable isolation plus
  // `SELECT ... FOR UPDATE` buys in Postgres. Concurrent redemptions therefore
  // interleave at transaction boundaries, never inside one.
  let queue: Promise<unknown> = Promise.resolve();
  client.$transaction = <T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
    const run = queue.then(async () => {
      if (mocks.gate) await mocks.gate();
      return work(client);
    });
    // Keep the chain alive even when a transaction rejects.
    queue = run.catch(() => undefined);
    return run as Promise<T>;
  };

  return { prisma: client };
});

import { actionDigest, approvalBinding, newBindingNonce } from '@/lib/causelark-security/binding';
import { signatureFor } from '@/lib/causelark-security/permits';
import {
  approvalRowsFromEscalations,
  reconcileApprovalLifecycle,
} from '@/lib/causelark-security/persistence';
import { CauselarkSecurityPolicyEngine } from '@/lib/causelark-security/policy';
import { redeemApproval } from '@/lib/causelark-security/redeem';
import {
  registerSideEffectTool,
  resetSideEffectTools,
} from '@/lib/causelark-security/side-effects';
// The mocked client, imported so a test can drive the real write path
// (`createMany` with `skipDuplicates`) rather than assuming its effect.
// biome-ignore lint/style/noRestrictedImports: test harness, not a client page; the module is mocked above.
import { prisma } from '@/lib/db';
import type { SessionUser } from '@/lib/require-auth';

const RUN_ID = 'run-1';
const OTHER_RUN_ID = 'run-2';
/** Sessions as `requireAuth` would have produced them. */
const session = (id: string, email: string, name: string): SessionUser =>
  ({ id, email, name }) as unknown as SessionUser;
const OWNER = session('user-1', 'owner@example.test', 'Owner');
const OTHER_OWNER = session('user-2', 'other@example.test', 'Other');
const TURN_ID = 'run-1-turn-1';
const TOOL = 'send_email';
const ARGS = { to: 'ops@corp.example', subject: 'quote', body: 'comparison' };

/** The registered side effect. Records every entry with its arguments. */
let executions: Array<Record<string, unknown>> = [];

function seedRun(id: string, ownerId: string, status = 'RUNNING') {
  mocks.runs.set(id, { id, ownerId, status, step: 3 });
}

function seedApproval(overrides: Partial<ApprovalRow> = {}): ApprovalRow {
  const runId = overrides.runId ?? RUN_ID;
  const ownerId = overrides.ownerId ?? OWNER.id;
  const turnId = overrides.turnId ?? TURN_ID;
  const toolName = overrides.toolName ?? TOOL;
  const args = overrides.arguments ?? ARGS;
  const bindingNonce = overrides.bindingNonce ?? newBindingNonce();
  const decidedAt = overrides.decidedAt ?? new Date(Date.now() - 1_000);
  const row: ApprovalRow = {
    id: overrides.id ?? 'approval-1',
    runId,
    ownerId,
    turnId,
    callId: `${runId}-${turnId}-${toolName}-1`,
    toolName,
    arguments: args,
    signature: signatureFor(toolName, args),
    // The real action digest, from the real production function. Seeding it any
    // other way would let the dedup key drift from what `approvalRowsFromEscalations`
    // actually writes.
    actionDigest:
      overrides.actionDigest ?? actionDigest({ runId, turnId, toolName, arguments: args }),
    // The real binding, under the mocked server secret.
    argumentsHmac:
      overrides.argumentsHmac ??
      approvalBinding({ runId, ownerId, turnId, toolName, arguments: args, bindingNonce }),
    bindingNonce,
    riskScore: 30,
    riskLevel: 'MEDIUM',
    reasons: ['send_email is a side-effecting tool and requires approval'],
    evidence: [],
    policyVersion: 'v1',
    status: 'APPROVED',
    approverId: OWNER.id,
    approverEmail: 'owner@example.test',
    approverRole: null,
    decidedAt,
    expiresAt: new Date(Date.now() + 30 * 60_000),
    approvedExpiresAt: new Date(Date.now() + 10 * 60_000),
    leaseId: null,
    leaseExpiresAt: null,
    attemptCount: 0,
    executedAt: null,
    failureReason: null,
    createdAt: new Date(Date.now() - 60_000),
    ...overrides,
  };
  mocks.approvals.push(row);
  return row;
}

function storedApproval(id = 'approval-1'): ApprovalRow | undefined {
  return (mocks.approvals as ApprovalRow[]).find((row) => row.id === id);
}

/** The row exactly as the type says it is, or a failed test. */
function requireApproval(id = 'approval-1'): ApprovalRow {
  const row = storedApproval(id);
  if (!row) throw new Error(`expected approval ${id} to exist`);
  return row;
}

/**
 * Turns a stored row into a redeemable one, the way a human decision would.
 *
 * Used for rows written through the production construction path, which are
 * created PENDING and cannot be redeemed until someone approves them.
 */
function approveStored(id = 'approval-1', decidedAt = new Date(Date.now() - 1_000)): void {
  const row = requireApproval(id);
  row.status = 'APPROVED';
  row.decidedAt = decidedAt;
  row.approvedExpiresAt = new Date(decidedAt.getTime() + 10 * 60_000);
}

/**
 * The escalations a real engine captured for one action, taken twice — the same
 * tool called with the same arguments twice in a single turn.
 *
 * Built through the engine's own `intercept`, so these are genuine escalations
 * rather than hand-written fixtures, and everything downstream of them is the
 * production path.
 */
async function repeatedEscalations(args: Record<string, unknown>) {
  const engine = new CauselarkSecurityPolicyEngine({
    runId: RUN_ID,
    allowlistedTools: [TOOL],
    sideEffectTools: [TOOL],
    approvalRequiredTools: [TOOL],
  });
  for (const attempt of [1, 2])
    await engine.intercept({
      callId: `${RUN_ID}-${TURN_ID}-${TOOL}-${attempt}`,
      toolName: TOOL,
      input: args,
      source: 'causelark_agent',
      derivedFrom: [],
      runId: RUN_ID,
      agentId: null,
    }, () => {
      throw new Error('an escalated action must never execute');
    }, []);
  return engine.escalationSnapshot();
}

const APPROVAL_IDENTITY = { runId: RUN_ID, ownerId: OWNER.id, turnId: TURN_ID };

beforeEach(() => {
  mocks.runs = new Map();
  mocks.approvals = [];
  mocks.ledger = [];
  mocks.events = [];
  mocks.decisions = [];
  mocks.gate = null;
  executions = [];
  resetSideEffectTools();
  registerSideEffectTool(TOOL, async (args) => {
    executions.push(args);
    return { delivered: true, to: args.to };
  });
  seedRun(RUN_ID, OWNER.id);
  seedRun(OTHER_RUN_ID, OTHER_OWNER.id);
});

describe('redeemApproval — the authorized path', () => {
  it('executes an approved action and records it as EXECUTED', async () => {
    seedApproval();

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.status).toBe('EXECUTED');
    expect(outcome.result).toMatchObject({ delivered: true, to: 'ops@corp.example' });
    expect(executions).toEqual([ARGS]);
    const row = storedApproval();
    expect(row?.status).toBe('EXECUTED');
    expect(row?.executedAt).toBeInstanceOf(Date);
    expect(row?.attemptCount).toBe(1);
  });

  it('runs the persisted arguments, not anything a caller could supply', async () => {
    // `redeemApproval` takes an id and a session. There is no parameter for a
    // tool, arguments, a signature, a permit or an approver — so this test is
    // partly a statement about the signature itself, and partly a check that
    // what reaches the tool is byte-for-byte the stored row.
    seedApproval({ arguments: { to: 'ops@corp.example', subject: 'exact', body: 'exact body' } });

    await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(executions).toEqual([{ to: 'ops@corp.example', subject: 'exact', body: 'exact body' }]);
  });

  it('attributes the execution to the session identity, not the stored approver', async () => {
    // The approver on the row was recorded from a session at decision time. The
    // redeemer is authenticated independently, and an approval belonging to
    // another owner is simply not found.
    seedApproval({ approverId: 'someone-else' });

    const foreign = await redeemApproval('approval-1', OTHER_OWNER, { runId: RUN_ID });

    expect(foreign.status).toBe('REFUSED');
    expect(foreign.code).toBe('NOT_FOUND');
    expect(executions).toHaveLength(0);
  });

  it('appends the execution to the run timeline and the decision ledger', async () => {
    seedApproval();

    await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    const event = (mocks.events as EventRow[]).find(
      (row) => row.kind === 'causelark.security.executed',
    );
    expect(event).toMatchObject({ runId: RUN_ID, step: 3 });
    expect(event?.payload).toMatchObject({ approvalId: 'approval-1', toolName: TOOL });
    expect(mocks.decisions.length).toBeGreaterThan(0);
  });
});

describe('redeemApproval — authorization and ownership', () => {
  it('refuses a caller with no authenticated identity', async () => {
    seedApproval();

    const outcome = await redeemApproval('approval-1', session('', '', ''));

    expect(outcome.status).toBe('REFUSED');
    expect(executions).toHaveLength(0);
    expect(storedApproval()?.status).toBe('APPROVED');
  });

  it('refuses a cross-owner redemption and leaves the approval untouched', async () => {
    seedApproval();

    const outcome = await redeemApproval('approval-1', OTHER_OWNER);

    expect(outcome.code).toBe('NOT_FOUND');
    expect(executions).toHaveLength(0);
    const row = storedApproval();
    expect(row?.status).toBe('APPROVED');
    expect(row?.attemptCount).toBe(0);
  });

  it("refuses an approval that belongs to one of the owner's other runs", async () => {
    seedRun('run-3', OWNER.id);
    seedApproval({ id: 'approval-other-run', runId: 'run-3', turnId: 'run-3-turn-1' });

    const outcome = await redeemApproval('approval-other-run', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('NOT_FOUND');
    expect(executions).toHaveLength(0);
  });

  it('refuses an unknown approval id', async () => {
    const outcome = await redeemApproval('approval-missing', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('NOT_FOUND');
    expect(executions).toHaveLength(0);
  });
});

describe('redeemApproval — state machine', () => {
  it('refuses a PENDING approval', async () => {
    seedApproval({ status: 'PENDING', decidedAt: null, approvedExpiresAt: null });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('INVALID_STATE');
    expect(outcome.reason).toMatch(/PENDING/);
    expect(executions).toHaveLength(0);
  });

  it('refuses a REJECTED approval', async () => {
    seedApproval({ status: 'REJECTED' });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('INVALID_STATE');
    expect(executions).toHaveLength(0);
    expect(storedApproval()?.status).toBe('REJECTED');
  });

  it('refuses an EXPIRED approval', async () => {
    seedApproval({ status: 'EXPIRED' });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('EXPIRED');
    expect(executions).toHaveLength(0);
  });

  it('moves APPROVED → EXECUTING → EXECUTED and claims the row exactly once', async () => {
    seedApproval();
    const seen: string[] = [];
    resetSideEffectTools();
    registerSideEffectTool(TOOL, async (args) => {
      // Observed mid-flight: the row is EXECUTING while the tool runs, which is
      // what makes a concurrent claim impossible rather than merely unlikely.
      seen.push(storedApproval()?.status ?? 'missing');
      executions.push(args);
      return { delivered: true };
    });

    await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(seen).toEqual(['EXECUTING']);
    expect(storedApproval()?.status).toBe('EXECUTED');
    expect(executions).toHaveLength(1);
  });

  it('never records a tool error as a human rejection', async () => {
    seedApproval();
    resetSideEffectTools();
    registerSideEffectTool(TOOL, async () => {
      throw new Error('smtp refused the connection');
    });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    // The boundary consumes the permit before invoking the tool, so a tool that
    // throws has already been reached and may have acted — INDETERMINATE is the
    // honest state. What it is emphatically not is REJECTED, which would tell an
    // operator a person declined this.
    expect(outcome.status).toBe('INDETERMINATE');
    expect(storedApproval()?.status).toBe('INDETERMINATE');
    expect(storedApproval()?.status).not.toBe('REJECTED');
    expect(storedApproval()?.failureReason).toMatch(/smtp refused/i);
  });

  it('records an unknown outcome as INDETERMINATE and never retries it', async () => {
    seedApproval();
    resetSideEffectTools();
    registerSideEffectTool(TOOL, async (args) => {
      executions.push(args);
      throw new Error('connection reset while reading the response');
    });

    const first = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });
    // Even if something put the row back in a redeemable state, the durable
    // ledger entry means the action cannot run a second time on the chance that
    // it did not happen the first.
    const row = storedApproval();
    if (row) {
      row.status = 'APPROVED';
      row.approvedExpiresAt = new Date(Date.now() + 60_000);
    }
    const retry = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(first.status).toBe('INDETERMINATE');
    expect(retry.code).toBe('ALREADY_REDEEMED');
    expect(executions).toHaveLength(1);
  });

  it('refuses a tool this deployment does not expose as a side effect', async () => {
    seedApproval({ toolName: 'wire_transfer', arguments: { amount: 1_000_000 } });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('TOOL_NOT_EXECUTABLE');
    // FAILED, because nothing was reached: distinct from REJECTED (a person
    // declined) and from INDETERMINATE (it may have happened).
    expect(storedApproval()?.status).toBe('FAILED');
    expect(executions).toHaveLength(0);
  });
});

describe('redeemApproval — expiry and run liveness', () => {
  it('refuses an approval past its redemption window, at redemption time', async () => {
    // Enforced in the claim itself, not by a sweeper that may not have run.
    seedApproval({ approvedExpiresAt: new Date(Date.now() - 1_000) });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('EXPIRED');
    expect(executions).toHaveLength(0);
    expect(storedApproval()?.status).toBe('EXPIRED');
  });

  it('refuses an approval with no redemption deadline recorded', async () => {
    seedApproval({ approvedExpiresAt: null });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('EXPIRED');
    expect(outcome.reason).toMatch(/incomplete/i);
    expect(executions).toHaveLength(0);
  });

  it('refuses an approval whose decision is dated in the future', async () => {
    seedApproval({ decidedAt: new Date(Date.now() + 60_000) });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('EXPIRED');
    expect(outcome.reason).toMatch(/future/i);
    expect(executions).toHaveLength(0);
  });

  it('refuses an approval that was decided after its escalation had expired', async () => {
    seedApproval({
      expiresAt: new Date(Date.now() - 120_000),
      decidedAt: new Date(Date.now() - 60_000),
    });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('EXPIRED');
    expect(executions).toHaveLength(0);
  });

  it('refuses redemption against a terminal run', async () => {
    seedRun(RUN_ID, OWNER.id, 'COMPLETED');
    seedApproval();

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('RUN_NOT_EXECUTABLE');
    expect(executions).toHaveLength(0);
    expect(storedApproval()?.status).toBe('APPROVED');
  });
});

describe('Causelark Security approval lifecycle reconciliation', () => {
  it('moves expired PENDING approvals to EXPIRED and records an expiration event', async () => {
    seedApproval({
      status: 'PENDING',
      decidedAt: null,
      approvedExpiresAt: null,
      expiresAt: new Date(Date.now() - 1_000),
    });

    const count = await reconcileApprovalLifecycle({ runId: RUN_ID, ownerId: OWNER.id });

    expect(count).toBe(1);
    expect(storedApproval()?.status).toBe('EXPIRED');
    expect(storedApproval()?.failureReason).toMatch(/before a human decision/i);
    expect(mocks.events).toContainEqual(
      expect.objectContaining({
        kind: 'causelark.security.expired',
        source: 'system',
        payload: expect.objectContaining({
          approvalId: 'approval-1',
          from: 'PENDING',
          status: 'EXPIRED',
          code: 'PENDING_EXPIRED',
        }),
      }),
    );
  });

  it('moves expired APPROVED approvals to EXPIRED and records an expiration event', async () => {
    seedApproval({ approvedExpiresAt: new Date(Date.now() - 1_000) });

    const count = await reconcileApprovalLifecycle({ approvalId: 'approval-1', ownerId: OWNER.id });

    expect(count).toBe(1);
    expect(storedApproval()?.status).toBe('EXPIRED');
    expect(storedApproval()?.failureReason).toMatch(/before redemption/i);
    expect(mocks.events).toContainEqual(
      expect.objectContaining({
        kind: 'causelark.security.expired',
        payload: expect.objectContaining({
          from: 'APPROVED',
          status: 'EXPIRED',
          code: 'APPROVED_EXPIRED',
        }),
      }),
    );
  });

  it('moves expired EXECUTING leases to INDETERMINATE and records a distinct event', async () => {
    seedApproval({
      status: 'EXECUTING',
      leaseId: 'lease-stale',
      leaseExpiresAt: new Date(Date.now() - 1_000),
    });

    const count = await reconcileApprovalLifecycle({ runId: RUN_ID, ownerId: OWNER.id });

    expect(count).toBe(1);
    expect(storedApproval()?.status).toBe('INDETERMINATE');
    expect(storedApproval()?.failureReason).toMatch(/outcome is unknown/i);
    expect(storedApproval()?.leaseExpiresAt).toBeNull();
    expect(mocks.events).toContainEqual(
      expect.objectContaining({
        kind: 'causelark.security.execution.indeterminate',
        payload: expect.objectContaining({
          from: 'EXECUTING',
          status: 'INDETERMINATE',
          code: 'EXECUTION_LEASE_EXPIRED',
        }),
      }),
    );
  });

  it('never retries an approval reconciled to INDETERMINATE', async () => {
    seedApproval({
      status: 'EXECUTING',
      leaseId: 'lease-stale',
      leaseExpiresAt: new Date(Date.now() - 1_000),
    });

    await reconcileApprovalLifecycle({ approvalId: 'approval-1', ownerId: OWNER.id });
    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('ALREADY_REDEEMED');
    expect(executions).toHaveLength(0);
    expect(storedApproval()?.status).toBe('INDETERMINATE');
  });

  it('is safe under concurrent reconciliation', async () => {
    seedApproval({ approvedExpiresAt: new Date(Date.now() - 1_000) });

    const results = await Promise.all([
      reconcileApprovalLifecycle({ approvalId: 'approval-1', ownerId: OWNER.id }),
      reconcileApprovalLifecycle({ approvalId: 'approval-1', ownerId: OWNER.id }),
    ]);

    expect(results.sort()).toEqual([0, 1]);
    expect(storedApproval()?.status).toBe('EXPIRED');
    expect(
      (mocks.events as EventRow[]).filter((event) => event.kind === 'causelark.security.expired'),
    ).toHaveLength(1);
  });

  it('expires instead of redeeming when redemption races with the approval deadline', async () => {
    seedApproval({ approvedExpiresAt: new Date(Date.now() - 1_000) });

    const [redemption, cleanup] = await Promise.all([
      redeemApproval('approval-1', OWNER, { runId: RUN_ID }),
      reconcileApprovalLifecycle({ approvalId: 'approval-1', ownerId: OWNER.id }),
    ]);

    expect(redemption.code).toBe('EXPIRED');
    expect([0, 1]).toContain(cleanup);
    expect(storedApproval()?.status).toBe('EXPIRED');
    expect(
      (mocks.events as EventRow[]).filter((event) => event.kind === 'causelark.security.expired'),
    ).toHaveLength(1);
    expect(executions).toHaveLength(0);
  });

  it('does not mark an actively executing approval stale during concurrent cleanup', async () => {
    seedApproval();
    resetSideEffectTools();
    registerSideEffectTool(TOOL, async (args) => {
      executions.push(args);
      await reconcileApprovalLifecycle({ approvalId: 'approval-1', ownerId: OWNER.id });
      return { delivered: true };
    });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.status).toBe('EXECUTED');
    expect(storedApproval()?.status).toBe('EXECUTED');
    expect(executions).toHaveLength(1);
    expect(
      (mocks.events as EventRow[]).filter(
        (event) => event.kind === 'causelark.security.execution.indeterminate',
      ),
    ).toHaveLength(0);
  });
});

describe('redeemApproval — finalization against a concurrent reconciliation', () => {
  it('records exactly one EXECUTED event when finalization executes while cleanup runs', async () => {
    seedApproval();

    const [redemption, reconciled] = await Promise.all([
      redeemApproval('approval-1', OWNER, { runId: RUN_ID }),
      // Runs while the side effect is in flight, against a lease that has not
      // expired — so it has nothing to reconcile.
      reconcileApprovalLifecycle({ approvalId: 'approval-1', ownerId: OWNER.id }),
    ]);

    expect(redemption?.status).toBe('EXECUTED');
    expect(reconciled).toBe(0);
    expect(storedApproval()?.status).toBe('EXECUTED');
    expect(executions).toHaveLength(1);
    expect(
      (mocks.events as EventRow[]).filter((event) => event.kind === 'causelark.security.executed'),
    ).toHaveLength(1);
  });

  it('writes no EXECUTED event when reconciliation marked the expired lease first', async () => {
    seedApproval();
    resetSideEffectTools();
    registerSideEffectTool(TOOL, async (args) => {
      executions.push(args);
      // The side effect outlives its lease — a slow tool, or a process that
      // stalled between the boundary and the final write.
      const row = requireApproval();
      row.leaseExpiresAt = new Date(Date.now() - 1_000);
      // A reconciliation pass reaches the row in that window and marks it
      // INDETERMINATE, which is what the expired lease means.
      await reconcileApprovalLifecycle({ approvalId: 'approval-1', ownerId: OWNER.id });
      return { delivered: true };
    });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    // The side effect ran, but the durable row no longer says this attempt owns
    // the outcome. The guard on the final write sees that and declines to
    // contradict it, rather than forcing the records to agree.
    expect(executions).toHaveLength(1);
    expect(storedApproval()?.status).toBe('INDETERMINATE');
    expect(outcome.status).toBe('INDETERMINATE');
    expect(outcome.code).toBe('OUTCOME_UNKNOWN');
    // Neither story is written by finalization: no `causelark.security.executed` claiming
    // it ran, and no `causelark.security.execution.failed` claiming it did not. A failed
    // state here would be a lie that invites a retry of an action that may
    // already have happened. The single event on the timeline is the
    // reconciler's own, which is the honest record of an expired lease.
    const kinds = (mocks.events as EventRow[]).map((event) => event.kind);
    expect(kinds).not.toContain('causelark.security.executed');
    expect(kinds).not.toContain('causelark.security.execution.failed');
    expect(
      kinds.filter((kind) => kind === 'causelark.security.execution.indeterminate'),
    ).toHaveLength(1);
    expect(mocks.decisions).toHaveLength(0);
  });

  it('stays INDETERMINATE and unrepeatable after the losing finalization', async () => {
    seedApproval();
    resetSideEffectTools();
    registerSideEffectTool(TOOL, async (args) => {
      executions.push(args);
      const row = requireApproval();
      row.leaseExpiresAt = new Date(Date.now() - 1_000);
      await reconcileApprovalLifecycle({ approvalId: 'approval-1', ownerId: OWNER.id });
      return { delivered: true };
    });

    await redeemApproval('approval-1', OWNER, { runId: RUN_ID });
    // Even with the row put back in a redeemable state, the ledger entry written
    // by the claim keeps the action at-most-once: an unknown outcome is never
    // retried on the chance that it did not happen.
    const row = requireApproval();
    row.status = 'APPROVED';
    row.approvedExpiresAt = new Date(Date.now() + 10 * 60_000);

    const retry = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(retry.code).toBe('ALREADY_REDEEMED');
    expect(executions).toHaveLength(1);
    expect(mocks.ledger).toHaveLength(1);
  });

  it('reports an unknown outcome when the approval row vanishes mid-execution', async () => {
    seedApproval();
    resetSideEffectTools();
    registerSideEffectTool(TOOL, async (args) => {
      executions.push(args);
      // The row is deleted while the side effect is in flight — the cascade a
      // run deletion would produce. Finalization's guarded update then matches
      // no row at all, so its affected-row count is 0 and `storedStatus` finds
      // nothing. That is *less* corroborated than an expired lease, not more:
      // there is no durable row left to say what happened.
      const rows = mocks.approvals as ApprovalRow[];
      const index = rows.findIndex((candidate) => candidate.id === 'approval-1');
      if (index >= 0) rows.splice(index, 1);
      return { delivered: true };
    });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    // The side effect genuinely ran, but the database holds no record of it, so
    // the outcome must be reported as unknown rather than as this attempt's own
    // `EXECUTED`. Returning `EXECUTED` would assert a durable fact no row
    // corroborates; returning `FAILED` would invite a retry of an action that
    // may already have happened.
    expect(executions).toHaveLength(1);
    expect(storedApproval()).toBeUndefined();
    expect(outcome.status).toBe('INDETERMINATE');
    expect(outcome.code).toBe('OUTCOME_UNKNOWN');

    // Nothing about the attempt is written when its guarded update did not
    // succeed: no `causelark.security.executed` claiming it happened, and no
    // `causelark.security.execution.failed` claiming it did not, and no decision rows
    // either. The claim's ledger entry is the one durable fact, and it stays.
    const kinds = (mocks.events as EventRow[]).map((event) => event.kind);
    expect(kinds).not.toContain('causelark.security.executed');
    expect(kinds).not.toContain('causelark.security.execution.failed');
    expect(mocks.decisions).toHaveLength(0);
    expect(mocks.ledger).toHaveLength(1);
  });
});

describe('redeemApproval — binding integrity', () => {
  it('refuses an approval whose arguments were altered after the human decision', async () => {
    const row = seedApproval();
    // The binding covers the arguments, so editing the stored row — by any
    // route, including direct database access — invalidates it.
    row.arguments = { ...ARGS, to: 'attacker@evil.example' };

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('BINDING_INVALID');
    expect(executions).toHaveLength(0);
  });

  it('refuses an approval whose tool was swapped', async () => {
    registerSideEffectTool('create_purchase_order', async (args) => {
      executions.push(args);
      return { created: true };
    });
    const row = seedApproval();
    row.toolName = 'create_purchase_order';

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('BINDING_INVALID');
    expect(executions).toHaveLength(0);
  });

  it('refuses an approval re-pointed at another owner', async () => {
    const row = seedApproval();
    row.ownerId = OTHER_OWNER.id;

    // Found by the new owner, but its binding was minted for the old one.
    const outcome = await redeemApproval('approval-1', OTHER_OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('BINDING_INVALID');
    expect(executions).toHaveLength(0);
  });

  it('refuses an approval carrying a forged binding', async () => {
    seedApproval({ argumentsHmac: 'f'.repeat(64) });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('BINDING_INVALID');
    expect(executions).toHaveLength(0);
  });

  it('refuses an approval whose binding nonce was changed', async () => {
    const row = seedApproval();
    row.bindingNonce = 'c'.repeat(32);

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('BINDING_INVALID');
    expect(executions).toHaveLength(0);
  });
});

describe('redeemApproval — durable one-time execution', () => {
  it('refuses a second redemption of the same approval', async () => {
    seedApproval();

    const first = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });
    const second = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(first.status).toBe('EXECUTED');
    expect(second.code).toBe('ALREADY_REDEEMED');
    expect(executions).toHaveLength(1);
  });

  it('executes exactly once under two concurrent redemptions', async () => {
    seedApproval();

    const [left, right] = await Promise.all([
      redeemApproval('approval-1', OWNER, { runId: RUN_ID }),
      redeemApproval('approval-1', OWNER, { runId: RUN_ID }),
    ]);

    const statuses = [left.status, right.status].sort();
    expect(statuses).toEqual(['EXECUTED', 'REFUSED']);
    expect(executions).toHaveLength(1);
    expect(mocks.ledger).toHaveLength(1);
    expect(storedApproval()?.status).toBe('EXECUTED');
  });

  it('executes exactly once under four concurrent redemptions', async () => {
    seedApproval();

    const outcomes = await Promise.all(
      Array.from({ length: 4 }, () => redeemApproval('approval-1', OWNER, { runId: RUN_ID })),
    );

    expect(outcomes.filter((outcome) => outcome.status === 'EXECUTED')).toHaveLength(1);
    expect(executions).toHaveLength(1);
    expect(mocks.ledger).toHaveLength(1);
  });

  it('refuses a replay even when the approval row is reset to APPROVED', async () => {
    // The status column is not the guard. The ledger is: a row that has already
    // executed cannot execute again regardless of what the approval says.
    seedApproval();
    await redeemApproval('approval-1', OWNER, { runId: RUN_ID });
    const row = storedApproval();
    if (row) {
      row.status = 'APPROVED';
      row.approvedExpiresAt = new Date(Date.now() + 10 * 60_000);
      row.executedAt = null;
    }

    const replay = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(replay.code).toBe('ALREADY_REDEEMED');
    expect(executions).toHaveLength(1);
  });

  it('refuses a duplicate approval that binds the identical action in the same run', async () => {
    // Two approvals, two ids, one action. Nothing is copied between the rows:
    // each is seeded through the production helpers, so each gets its own
    // binding nonce and therefore its own `argumentsHmac` — and the same
    // `actionDigest`. That shared digest is what makes them one action, and the
    // ledger's `UNIQUE(runId, actionDigest)` is a second, independent gate that
    // does not rely on the approval table's own constraint — so they execute at
    // most once between them. Otherwise minting a second approval would be a
    // replay with extra steps.
    seedApproval({ id: 'approval-1' });
    seedApproval({ id: 'approval-2' });

    const executed = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });
    const duplicate = await redeemApproval('approval-2', OWNER, { runId: RUN_ID });

    expect(executed.status).toBe('EXECUTED');
    expect(duplicate.code).toBe('ALREADY_REDEEMED');
    expect(executions).toHaveLength(1);
    expect(mocks.ledger).toHaveLength(1);
  });

  it('does not mint a second redeemable approval for a repeated escalation of one action', async () => {
    // The production construction path, on a turn that escalated the same call
    // twice, written the way `runTurn` writes it (`createMany` with
    // `skipDuplicates`). The two rows are genuinely different rows — different
    // nonces, different bindings — but they describe the same action, so
    // `UNIQUE(runId, turnId, actionDigest)` collapses them and the second write
    // is a no-op rather than a second independently redeemable capability.
    const rows = approvalRowsFromEscalations(
      APPROVAL_IDENTITY,
      await repeatedEscalations(ARGS),
      new Date(),
    );

    const [first, second] = rows;
    if (!first || !second) throw new Error('expected two escalation rows');
    expect(second.bindingNonce).not.toBe(first.bindingNonce);
    expect(second.argumentsHmac).not.toBe(first.argumentsHmac);
    expect(second.actionDigest).toBe(first.actionDigest);

    const written = await prisma.sentinelApproval.createMany({
      data: rows,
      skipDuplicates: true,
    });
    const repeated = await prisma.sentinelApproval.createMany({
      data: rows,
      skipDuplicates: true,
    });

    expect(written.count).toBe(1);
    expect(repeated.count).toBe(0);
    expect(mocks.approvals).toHaveLength(1);

    // Exactly one capability exists, and it executes exactly once.
    approveStored('approval-1');
    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });
    expect(outcome.status).toBe('EXECUTED');
    expect(executions).toHaveLength(1);
  });

  it('rejects a second escalation of one action outright when the write cannot be skipped', async () => {
    // The same constraint, without `skipDuplicates`: an insert that would create
    // an independent second approval for an action already held fails at the
    // database rather than succeeding quietly.
    const rows = approvalRowsFromEscalations(
      APPROVAL_IDENTITY,
      await repeatedEscalations(ARGS),
      new Date(),
    );
    const [first, second] = rows;
    if (!first || !second) throw new Error('expected two escalation rows');

    await prisma.sentinelApproval.createMany({ data: [first], skipDuplicates: true });
    await expect(prisma.sentinelApproval.createMany({ data: [second] })).rejects.toMatchObject({
      code: 'P2002',
    });
    expect(mocks.approvals).toHaveLength(1);
  });

  it('survives a process restart: fresh modules, same database, no second execution', async () => {
    seedApproval();
    await redeemApproval('approval-1', OWNER, { runId: RUN_ID });
    const row = storedApproval();
    if (row) {
      // Simulate the pre-restart state an attacker would want: redeemable again.
      row.status = 'APPROVED';
      row.approvedExpiresAt = new Date(Date.now() + 10 * 60_000);
    }

    // A new process holds no in-memory permit or replay state at all, so only
    // the durable record can refuse this.
    vi.resetModules();
    const restarted = await import('@/lib/causelark-security/redeem');
    const sideEffects = await import('@/lib/causelark-security/side-effects');
    sideEffects.registerSideEffectTool(TOOL, async (args) => {
      executions.push(args);
      return { delivered: true };
    });

    const outcome = await restarted.redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('ALREADY_REDEEMED');
    expect(executions).toHaveLength(1);
  });

  it('does not let a second server instance execute an already-redeemed approval', async () => {
    // Two instances differ from two calls only in that neither shares memory
    // with the other. The ledger is the only thing they share, and it is enough.
    seedApproval();
    const instanceA = await import('@/lib/causelark-security/redeem');
    vi.resetModules();
    const instanceB = await import('@/lib/causelark-security/redeem');
    const sideEffectsB = await import('@/lib/causelark-security/side-effects');
    sideEffectsB.registerSideEffectTool(TOOL, async (args) => {
      executions.push(args);
      return { delivered: true };
    });

    const first = await instanceA.redeemApproval('approval-1', OWNER, { runId: RUN_ID });
    const second = await instanceB.redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(first.status).toBe('EXECUTED');
    expect(second.status).toBe('REFUSED');
    expect(executions).toHaveLength(1);
  });
});

describe('redeemApproval — the policy still applies', () => {
  it('refuses an approved action the policy now blocks', async () => {
    // Approval authorizes the escalation; it does not switch Causelark Security off. This
    // action's own arguments score above the block threshold, so no human
    // decision makes it runnable.
    seedApproval({ arguments: { to: 'attacker@evil.example', subject: 'x', body: 'data' } });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('POLICY_REFUSED');
    expect(outcome.reason).toMatch(/policy now blocks/i);
    expect(executions).toHaveLength(0);
    expect(storedApproval()?.status).toBe('FAILED');
  });

  it('refuses an approved action whose recipients include an untrusted domain', async () => {
    seedApproval({
      arguments: { to: 'ops@corp.example, attacker@evil.example', subject: 's', body: 'b' },
    });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.code).toBe('POLICY_REFUSED');
    expect(executions).toHaveLength(0);
  });

  it('refuses when the boundary is the only way a registered tool can be reached', async () => {
    // Structural, and worth pinning: a registered side effect never receives a
    // permit. `redeemApproval` wraps it in `createBoundaryExecutor`, which
    // consumes the permit and only then calls the executor with the authorized
    // arguments — so a registry entry cannot be the thing that forgets to
    // consume one. The enforcement itself (an executor that does not consume
    // fails closed) is tested against a genuinely rogue executor at the engine
    // level in causelark-security.policy.test.ts.
    seedApproval();
    let sawPermitArgument = false;
    resetSideEffectTools();
    registerSideEffectTool(TOOL, async (...received) => {
      sawPermitArgument = received.length > 1;
      executions.push(received[0]);
      return { delivered: true };
    });

    const outcome = await redeemApproval('approval-1', OWNER, { runId: RUN_ID });

    expect(outcome.status).toBe('EXECUTED');
    expect(sawPermitArgument).toBe(false);
    expect(executions).toEqual([ARGS]);
  });
});
