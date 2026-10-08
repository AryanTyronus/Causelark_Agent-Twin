import 'server-only';

import { randomUUID } from 'node:crypto';
import { Prisma, type SentinelApproval } from '@prisma/client';
import { allocateEventSequence, jsonValue } from '@/lib/business/simulation-persistence';
import { verifyApprovalBinding } from '@/lib/causelark-security/binding';
import { createBoundaryExecutor } from '@/lib/causelark-security/boundary';
import type { CauselarkSecurityToolCall } from '@/lib/causelark-security/contracts';
import {
  decisionRowsFromAudit,
  reconcileApprovalLifecycleInTransaction,
} from '@/lib/causelark-security/persistence';
import {
  type ApprovalAuthorizationVerifier,
  type CauselarkSecurityAuthorizedStatus,
  CauselarkSecurityPolicyEngine,
} from '@/lib/causelark-security/policy';
import { sideEffectTool, sideEffectToolNames } from '@/lib/causelark-security/side-effects';
import { prisma } from '@/lib/db';
import type { SessionUser } from '@/lib/require-auth';

//
// The one path from a human approval to a real side effect.
//
// Everything about the action comes from the persisted approval row. The caller
// supplies an approval id and an authenticated session, and nothing else — no
// tool name, no arguments, no signature, no permit, no approver identity. There
// is deliberately no parameter through which a request could describe a
// different action than the one Causelark Security held and a human approved.
//
// The ordering below is the security argument, so it is worth stating plainly:
// the row is read and checked, the row is atomically claimed, the claim is
// recorded durably, and only then does anything execute. Each step is either a
// single statement the database serializes or a constraint the database
// enforces, so two servers racing on the same approval cannot both proceed.
//

/** Run states in which no approval may be redeemed. */
const TERMINAL_RUN_STATUSES = new Set([
  'COMPLETED',
  'FAILED',
  'TIMEOUT',
  'ERROR',
  'LIMIT_REACHED',
  'ABORTED',
]);

/** How long a redemption may hold its lease before the outcome is unknown. */
const LEASE_TTL_MS = 2 * 60 * 1000;

export type RedemptionStatus = CauselarkSecurityAuthorizedStatus | 'REFUSED';

export interface RedemptionResult {
  status: RedemptionStatus;
  /** Stable machine-readable refusal cause, for the API layer to map. */
  code:
    | 'EXECUTED'
    | 'NOT_FOUND'
    | 'INVALID_STATE'
    | 'EXPIRED'
    | 'RUN_NOT_EXECUTABLE'
    | 'BINDING_INVALID'
    | 'TOOL_NOT_EXECUTABLE'
    | 'ALREADY_REDEEMED'
    | 'POLICY_REFUSED'
    | 'EXECUTION_FAILED'
    | 'OUTCOME_UNKNOWN';
  reason: string | null;
  approvalId: string;
  result?: unknown;
}

function refusal(
  code: RedemptionResult['code'],
  reason: string,
  approvalId: string,
): RedemptionResult {
  return { status: 'REFUSED', code, reason, approvalId };
}

/** A persisted timestamp is only usable if it exists and is a real instant. */
function usableInstant(value: Date | null | undefined): number | null {
  if (!(value instanceof Date)) return null;
  const time = value.getTime();
  return Number.isFinite(time) ? time : null;
}

/** The approval's arguments, or null if the stored value is not an object. */
function storedArguments(value: Prisma.JsonValue): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

type ClaimOutcome =
  | { kind: 'CLAIMED'; row: SentinelApproval; leaseId: string }
  | { kind: 'REFUSED'; result: RedemptionResult };

/**
 * Validates and atomically claims the approval.
 *
 * The claim is the security boundary. It is one `UPDATE ... WHERE` carrying the
 * id, the owner, the required `APPROVED` state and the redemption deadline, so a
 * row that has been redeemed, rejected, expired or claimed by another server
 * fails to match and this redemption stops. Immediately after, the ledger insert
 * makes the claim durable: `UNIQUE(approvalId)` and `UNIQUE(runId, actionDigest)`
 * mean a second attempt — in this process, in another process, after a restart,
 * or through a duplicate approval for the same action — aborts on a constraint
 * rather than executing.
 *
 * The ledger keys on `actionDigest`, not `argumentsHmac`. The HMAC includes the
 * row's per-row `bindingNonce`, so two approvals for one action never share one
 * and a constraint over it could never collide; the nonce-free digest is what
 * makes "this action has already executed under this run" an enforceable fact.
 */
async function claimApproval(
  approvalId: string,
  ownerId: string,
  now: Date,
  expectedRunId?: string,
): Promise<ClaimOutcome> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        await reconcileApprovalLifecycleInTransaction(tx, {
          approvalId,
          ownerId,
          ...(expectedRunId ? { runId: expectedRunId } : {}),
          now,
        });
        const row = await tx.sentinelApproval.findFirst({
          where: {
            id: approvalId,
            ownerId,
            // When the caller reached this through a run's URL, the approval must
            // belong to that run. Without it, one of an owner's runs could redeem
            // another's approval.
            ...(expectedRunId ? { runId: expectedRunId } : {}),
          },
          include: { run: { select: { status: true } } },
        });
        // Owner scoping is part of the lookup, so another user's approval is
        // indistinguishable from one that does not exist.
        if (!row)
          return {
            kind: 'REFUSED' as const,
            result: refusal('NOT_FOUND', 'No such approval for this owner', approvalId),
          };
        if (row.status !== 'APPROVED')
          return {
            kind: 'REFUSED' as const,
            result: refusal(
              row.status === 'EXPIRED'
                ? 'EXPIRED'
                : row.status === 'EXECUTED' ||
                    row.status === 'EXECUTING' ||
                    row.status === 'INDETERMINATE'
                  ? 'ALREADY_REDEEMED'
                  : 'INVALID_STATE',
              `Approval is ${row.status}, not APPROVED`,
              approvalId,
            ),
          };

        // Expiry is checked here and again in the claim's WHERE clause. A
        // missing, unparseable or not-yet-reached decision timestamp fails
        // closed: an approval whose timing cannot be established is not one
        // whose authority can be.
        const decidedAt = usableInstant(row.decidedAt);
        const redeemBy = usableInstant(row.approvedExpiresAt);
        const pendingDeadline = usableInstant(row.expiresAt);
        if (decidedAt == null || redeemBy == null || pendingDeadline == null)
          return {
            kind: 'REFUSED' as const,
            result: refusal('EXPIRED', 'Approval timestamps are incomplete', approvalId),
          };
        if (decidedAt > now.getTime())
          return {
            kind: 'REFUSED' as const,
            result: refusal('EXPIRED', 'Approval decision is dated in the future', approvalId),
          };
        if (decidedAt > pendingDeadline)
          return {
            kind: 'REFUSED' as const,
            result: refusal('EXPIRED', 'Approval was decided after it expired', approvalId),
          };
        if (redeemBy <= now.getTime())
          return {
            kind: 'REFUSED' as const,
            result: refusal('EXPIRED', 'Approval is past its redemption window', approvalId),
          };

        if (TERMINAL_RUN_STATUSES.has(row.run.status))
          return {
            kind: 'REFUSED' as const,
            result: refusal(
              'RUN_NOT_EXECUTABLE',
              `Run is ${row.run.status}; no further side effects may execute`,
              approvalId,
            ),
          };

        const args = storedArguments(row.arguments);
        if (!args)
          return {
            kind: 'REFUSED' as const,
            result: refusal('BINDING_INVALID', 'Approval arguments are not an object', approvalId),
          };
        // The binding covers the run, owner, turn, tool and arguments, so this
        // single check is what rejects a row whose tool was swapped, whose
        // arguments were edited, or which was re-pointed at another run or owner
        // after a human approved it.
        if (
          !verifyApprovalBinding(
            {
              runId: row.runId,
              ownerId: row.ownerId,
              turnId: row.turnId,
              toolName: row.toolName,
              arguments: args,
              bindingNonce: row.bindingNonce,
            },
            row.argumentsHmac,
          )
        )
          return {
            kind: 'REFUSED' as const,
            result: refusal(
              'BINDING_INVALID',
              'Approval binding does not verify; the stored action was altered',
              approvalId,
            ),
          };

        const leaseId = randomUUID();
        const claimed = await tx.sentinelApproval.updateMany({
          where: {
            id: approvalId,
            ownerId,
            status: 'APPROVED',
            approvedExpiresAt: { gt: now },
          },
          data: {
            status: 'EXECUTING',
            leaseId,
            leaseExpiresAt: new Date(now.getTime() + LEASE_TTL_MS),
            attemptCount: { increment: 1 },
          },
        });
        if (claimed.count !== 1)
          return {
            kind: 'REFUSED' as const,
            result: refusal(
              'ALREADY_REDEEMED',
              'Approval was claimed by another redemption',
              approvalId,
            ),
          };

        await tx.sentinelExecutionLedger.create({
          data: {
            runId: row.runId,
            approvalId: row.id,
            // The at-most-once key. `argumentsHmac` is recorded beside it as the
            // authorization this execution spent, but it is the nonce-free action
            // digest that makes a replay through a *different* approval row for
            // the same action collide here.
            actionDigest: row.actionDigest,
            argumentsHmac: row.argumentsHmac,
            toolName: row.toolName,
            leaseId,
          },
        });
        return { kind: 'CLAIMED' as const, row, leaseId };
      },
      // Serializable: the read that justifies the claim and the claim itself
      // must not straddle another transaction's commit.
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  } catch (error) {
    // A unique violation on the ledger is the durable replay guard firing, and a
    // serialization failure is two redemptions racing. Both mean this attempt
    // must not execute, and neither is a server fault.
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2002')
        return {
          kind: 'REFUSED',
          result: refusal(
            'ALREADY_REDEEMED',
            'This action has already been executed under an approval',
            approvalId,
          ),
        };
      if (error.code === 'P2034')
        return {
          kind: 'REFUSED',
          result: refusal(
            'ALREADY_REDEEMED',
            'Approval was claimed by a concurrent redemption',
            approvalId,
          ),
        };
    }
    throw error;
  }
}

/**
 * Executes one approved action.
 *
 * The caller provides the approval id and its own authenticated session. See the
 * module comment for why that is the whole interface. `scope.runId` only narrows
 * it further — it is the run whose URL the request arrived through, and the
 * approval must belong to it.
 */
export async function redeemApproval(
  approvalId: string,
  session: SessionUser,
  scope: { runId?: string } = {},
): Promise<RedemptionResult> {
  // Identity comes from the session Causelark already authenticated, never from
  // the request body. There is no parameter here that could name an approver.
  const ownerId = session.id;
  if (!ownerId) return refusal('NOT_FOUND', 'No authenticated identity', approvalId);

  const now = new Date();
  const claim = await claimApproval(approvalId, ownerId, now, scope.runId);
  if (claim.kind === 'REFUSED') return claim.result;
  const { row, leaseId } = claim;

  const args = storedArguments(row.arguments) ?? {};
  const executor = sideEffectTool(row.toolName);
  if (!executor)
    return finalize(
      row,
      leaseId,
      refusal(
        'TOOL_NOT_EXECUTABLE',
        `Tool '${row.toolName}' is not a registered side effect in this deployment`,
        approvalId,
      ),
    );

  // A fresh engine, configured from the deployment's own side-effect registry —
  // not from anything on the approval. Human approval authorized the escalation;
  // it did not turn the policy off, so the allowlist, the risk evaluation, the
  // replay guard and the fail-closed behaviour all still apply below.
  const registered = sideEffectToolNames();
  const verifyAuthorization: ApprovalAuthorizationVerifier = (authorization, call) => {
    if (authorization.approvalId !== row.id) return false;
    if (authorization.leaseId !== leaseId) return false;
    if (authorization.argumentsHmac !== row.argumentsHmac) return false;
    if (call.toolName !== row.toolName) return false;
    // Recomputed over the call that is about to run, not over the row. This is
    // the step that makes argument substitution impossible: different arguments
    // produce a different HMAC, which no longer matches the stored one.
    return verifyApprovalBinding(
      {
        runId: row.runId,
        ownerId: row.ownerId,
        turnId: row.turnId,
        toolName: call.toolName,
        arguments: call.input,
        bindingNonce: row.bindingNonce,
      },
      authorization.argumentsHmac,
    );
  };
  const engine = new CauselarkSecurityPolicyEngine({
    runId: row.runId,
    allowlistedTools: registered,
    sideEffectTools: registered,
    approvalRequiredTools: registered,
    policyVersion: row.policyVersion,
    verifyAuthorization,
  });
  // The approval vouches for this exact action, so a write naming it is no longer
  // an unapproved write. Bound to the arguments, so the id cannot vouch for
  // anything else.
  engine.registerApprovedAction(row.id, row.toolName, args);

  const call: CauselarkSecurityToolCall = {
    callId: row.callId,
    toolName: row.toolName,
    // Reconstructed from the persisted row — the authoritative description of
    // what a human approved.
    input: args,
    source: 'causelark_security_approved',
    derivedFrom: [],
    runId: row.runId,
    agentId: null,
  };

  const outcome = await engine.executeAuthorized(
    call,
    createBoundaryExecutor({
      permits: engine.permits,
      toolName: row.toolName,
      arguments: args,
      invoke: (authorized) => executor(authorized),
      trust: 'untrusted_data',
      fixtureId: 'sentinel-approved-v1',
    }),
    {
      approvalId: row.id,
      argumentsHmac: row.argumentsHmac,
      approverId: row.approverId ?? '',
      leaseId,
    },
  );

  const mapped: RedemptionResult =
    outcome.status === 'EXECUTED'
      ? {
          status: 'EXECUTED',
          code: 'EXECUTED',
          reason: null,
          approvalId,
          result: outcome.observation.result?.data,
        }
      : outcome.status === 'REFUSED'
        ? refusal('POLICY_REFUSED', outcome.reason ?? 'Policy refused the call', approvalId)
        : {
            status: outcome.status,
            code: outcome.status === 'FAILED' ? 'EXECUTION_FAILED' : 'OUTCOME_UNKNOWN',
            reason: outcome.reason,
            approvalId,
          };
  return finalize(row, leaseId, mapped, engine);
}

/**
 * Records what became of the attempt, in one transaction.
 *
 * The approval's terminal state, the run's timeline entry and the security
 * decision rows commit together, so the durable record cannot disagree with
 * itself about whether a side effect happened.
 *
 * The four outcomes stay distinct in the database. In particular an
 * `INDETERMINATE` approval is terminal and is never re-offered for redemption:
 * the ledger entry stays in place, so nothing — not a retry, not a sweeper, not
 * a second server — can run the action again on the chance that it did not
 * happen the first time.
 *
 * The guarded `updateMany` is the whole reason this is safe to run alongside the
 * lifecycle reconciler, and its affected-row count is read rather than assumed.
 * See `unrecordedResult` for what happens when it is not 1.
 */
async function finalize(
  row: SentinelApproval,
  leaseId: string,
  result: RedemptionResult,
  engine?: CauselarkSecurityPolicyEngine,
): Promise<RedemptionResult> {
  const status =
    result.status === 'EXECUTED'
      ? 'EXECUTED'
      : result.status === 'INDETERMINATE'
        ? 'INDETERMINATE'
        : 'FAILED';
  const now = new Date();
  const recorded = await prisma.$transaction(async (tx) => {
    // Guarded by the lease: a stale attempt cannot overwrite the outcome
    // recorded by whichever redemption actually holds the claim.
    const updated = await tx.sentinelApproval.updateMany({
      where: { id: row.id, leaseId, status: 'EXECUTING' },
      data: {
        status,
        executedAt: result.status === 'EXECUTED' ? now : null,
        failureReason: result.reason,
        leaseExpiresAt: null,
      },
    });
    // The count is not decoration. It is the only thing that says whether this
    // attempt still owns the outcome. Zero means the row left EXECUTING
    // underneath us — the lifecycle reconciler marked its expired lease
    // INDETERMINATE, or another attempt holds it — so this attempt's outcome is
    // not the row's outcome, and nothing about it may be written. An
    // `causelark.security.executed` entry here would put the timeline and the approval row
    // in direct contradiction, which is precisely the disagreement the
    // reconciliation pass exists to resolve. Nothing is written at all, decision
    // rows included: the durable record keeps the single story the row tells.
    if (updated.count !== 1)
      return { recorded: false as const, status: await storedStatus(tx, row.id) };

    const sequence = await allocateEventSequence(tx, row.runId);
    const run = await tx.simulationRun.findFirst({
      where: { id: row.runId },
      select: { step: true },
    });
    await tx.simulationEvent.create({
      data: {
        runId: row.runId,
        sequence,
        step: run?.step ?? 0,
        kind:
          result.status === 'EXECUTED'
            ? 'causelark.security.executed'
            : 'causelark.security.execution.failed',
        source: 'system',
        summary:
          result.status === 'EXECUTED'
            ? `Causelark Security executed approved ${row.toolName}.`
            : `Causelark Security did not execute ${row.toolName}: ${result.reason ?? status}.`,
        payload: jsonValue({
          approvalId: row.id,
          toolName: row.toolName,
          status,
          code: result.code,
          approverId: row.approverId,
          reason: result.reason,
        }),
      },
    });
    if (engine) {
      const decisionRows = decisionRowsFromAudit(
        row.runId,
        engine.auditSnapshot(),
        await tx.sentinelDecisionEvent.count({ where: { runId: row.runId } }),
      );
      if (decisionRows.length) await tx.sentinelDecisionEvent.createMany({ data: decisionRows });
    }
    return { recorded: true as const, status };
  });
  if (recorded.recorded) return result;
  return unrecordedResult(row, result, recorded.status);
}

/** The approval's current durable status, or null if the row is gone. */
async function storedStatus(
  tx: Prisma.TransactionClient,
  approvalId: string,
): Promise<string | null> {
  const current = await tx.sentinelApproval.findFirst({
    where: { id: approvalId },
    select: { status: true },
  });
  return current?.status ?? null;
}

/**
 * What to report when the row left EXECUTING before this attempt could record
 * its outcome.
 *
 * The durable row owns the truth, so this reports the state the row is actually
 * in rather than this attempt's outcome — and in particular it never invents a
 * `FAILED` to make the two agree. Two states reach here, and both are uncertain
 * in the same direction:
 *
 * - `INDETERMINATE`: the side effect may already have happened. Reporting it as
 *   a failure would invite exactly the retry that must not happen, and
 *   reporting it as `EXECUTED` would claim a durable outcome the approval row
 *   denies.
 * - `null`: the approval row is gone entirely — its run was deleted while the
 *   side effect was in flight. Nothing at all corroborates this attempt's
 *   outcome, which is *at least* as uncertain as an expired lease, so it is
 *   reported the same way rather than passed through as the attempt's own
 *   result.
 *
 * Either way the caller is told the outcome is unknown, which is the truth, and
 * the ledger entry left in place by the claim keeps the action unrepeatable.
 * Only a row that is still in some other state has a durable outcome to speak
 * for itself, so only then does the attempt's own result stand.
 */
function unrecordedResult(
  row: SentinelApproval,
  result: RedemptionResult,
  status: string | null,
): RedemptionResult {
  if (status !== 'INDETERMINATE' && status !== null) return result;
  return {
    status: 'INDETERMINATE',
    code: 'OUTCOME_UNKNOWN',
    reason:
      status === null
        ? `The approval record no longer exists, so this attempt's outcome is not corroborated by any durable row.`
        : result.status === 'EXECUTED'
          ? `The side effect ran, but the approval's execution lease had already expired; the durable record stays indeterminate.`
          : result.reason,
    approvalId: row.id,
  };
}
