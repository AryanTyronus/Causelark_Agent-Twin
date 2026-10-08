import 'server-only';

import type { Prisma, SentinelApproval, SentinelDecisionEvent } from '@prisma/client';
import { allocateEventSequence, jsonValue } from '@/lib/business/simulation-persistence';
import { actionDigest, approvalBinding, newBindingNonce } from '@/lib/causelark-security/binding';
import type {
  CauselarkSecurityApprovalRecord as CauselarkSecurityApprovalRecordType,
  CauselarkSecurityAuditEvent,
} from '@/lib/causelark-security/contracts';
import {
  CauselarkSecurityApprovalRecord,
  CauselarkSecurityDecisionKind,
  CauselarkSecurityRiskLevel,
} from '@/lib/causelark-security/contracts';
import type { CauselarkSecurityEscalation } from '@/lib/causelark-security/policy';
import { prisma } from '@/lib/db';

/**
 * The durable record of one run's security work.
 *
 * The in-memory policy engine stays the authority while a turn runs — permits,
 * replay state and approval decisions are engine-local by design. This module
 * is the ledger: each turn's decisions and each human approval decision are
 * written beside the run's other records, so the audit trail survives the
 * process and a deleted run takes it with it. Every writer takes a transaction
 * client (`tx`) so a turn's security rows commit atomically with its other
 * records, never half-persisted.
 */

/** The decision data the audit trail carries per evaluate() outcome. */
export interface AuditDecisionData {
  decision?: string;
  risk?: { score?: number; level?: string; evidence?: unknown[] };
  reasons?: string[];
  policyVersion?: string;
  callId?: string;
  requiredApproval?: boolean;
}

/** True when the audit event's data payload is a policy decision record. */
export function isDecisionData(data: Record<string, unknown>): boolean {
  return typeof data.decision === 'string' && data.risk != null && Array.isArray(data.reasons);
}

export function toDecisionRow(
  runId: string,
  sequence: number,
  callId: string,
  toolName: string,
  eventType: string,
  data: AuditDecisionData,
): Prisma.SentinelDecisionEventCreateManyInput {
  const risk = (data.risk ?? {}) as {
    score?: number;
    level?: string;
    evidence?: unknown[];
  };
  const decision = CauselarkSecurityDecisionKind.safeParse(data.decision);
  const level = CauselarkSecurityRiskLevel.safeParse(risk.level);
  return {
    runId,
    sequence,
    callId,
    toolName,
    decision: decision.success ? decision.data : 'BLOCK',
    riskScore: typeof risk.score === 'number' ? risk.score : eventType === 'ERROR' ? 100 : 0,
    riskLevel: level.success ? level.data : eventType === 'ERROR' ? 'CRITICAL' : 'LOW',
    reasons: jsonValue(data.reasons ?? []),
    evidence: jsonValue(risk.evidence ?? []),
    // Carried from the decision rather than hardcoded: the ledger has to be able
    // to answer "which decisions required a human?", and an ESCALATE row that
    // claims it needed no approval makes that unanswerable.
    requiredApproval:
      data.requiredApproval === true || (decision.success && decision.data === 'ESCALATE'),
    policyVersion: data.policyVersion ?? 'v1',
  };
}

/**
 * Map a turn's audit trail onto decision rows, continuing the run's per-run
 * decision numbering (not the global event timeline), so each turn appends
 * without rewriting history.
 */
export function decisionRowsFromAudit(
  runId: string,
  auditEvents: readonly CauselarkSecurityAuditEvent[],
  firstSequence: number,
): Prisma.SentinelDecisionEventCreateManyInput[] {
  let sequence = firstSequence;
  const rows: Prisma.SentinelDecisionEventCreateManyInput[] = [];
  for (const event of auditEvents) {
    if (!isDecisionData(event.data)) continue;
    const decisionData: AuditDecisionData = event.data;
    rows.push(
      toDecisionRow(
        runId,
        sequence++,
        decisionData.callId ?? `audit-${event.eventId}`,
        event.toolName ?? 'unknown',
        event.eventType,
        decisionData,
      ),
    );
  }
  return rows;
}

export function toApprovalRecord(row: SentinelApproval): CauselarkSecurityApprovalRecordType {
  return CauselarkSecurityApprovalRecord.parse({
    approvalId: row.id,
    runId: row.runId,
    toolName: row.toolName,
    arguments: row.arguments,
    signature: row.signature,
    riskScore: row.riskScore,
    riskLevel: CauselarkSecurityRiskLevel.parse(row.riskLevel),
    reasons: row.reasons,
    status: row.status,
    approver:
      row.approverId == null ? null : { userId: row.approverId, email: row.approverEmail ?? null },
    decidedAt: row.decidedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt.toISOString(),
    approvedExpiresAt: row.approvedExpiresAt?.toISOString() ?? null,
    executedAt: row.executedAt?.toISOString() ?? null,
    failureReason: row.failureReason ?? null,
    createdAt: row.createdAt.toISOString(),
  });
}

/** How long a held escalation waits for a human before it expires. */
export const APPROVAL_PENDING_TTL_MS = 30 * 60 * 1000;

/**
 * How long an APPROVED approval stays redeemable.
 *
 * An approved-but-unexecuted approval is a bearer authorization to perform a
 * real side effect, so it gets a deliberately short window. Past it the
 * authorization is gone and a human has to look at the action again, which is
 * the point: nobody approved "this action, whenever".
 */
export const APPROVAL_REDEMPTION_TTL_MS = 10 * 60 * 1000;

export interface ApprovalLifecycleReconciliationScope {
  approvalId?: string;
  runId?: string;
  ownerId?: string;
  now?: Date;
}

interface LifecycleTransition {
  from: string;
  to: 'EXPIRED' | 'INDETERMINATE';
  kind: string;
  summary: string;
  reason: string;
  code: string;
}

function lifecycleTransition(row: SentinelApproval): LifecycleTransition | null {
  if (row.status === 'PENDING')
    return {
      from: 'PENDING',
      to: 'EXPIRED',
      kind: 'causelark.security.expired',
      summary: `Causelark Security expired pending ${row.toolName} approval.`,
      reason: 'Approval expired before a human decision.',
      code: 'PENDING_EXPIRED',
    };
  if (row.status === 'APPROVED')
    return {
      from: 'APPROVED',
      to: 'EXPIRED',
      kind: 'causelark.security.expired',
      summary: `Causelark Security expired approved ${row.toolName} approval before redemption.`,
      reason: 'Approved approval expired before redemption.',
      code: 'APPROVED_EXPIRED',
    };
  if (row.status === 'EXECUTING')
    return {
      from: 'EXECUTING',
      to: 'INDETERMINATE',
      kind: 'causelark.security.execution.indeterminate',
      summary: `Causelark Security marked ${row.toolName} execution indeterminate after its lease expired.`,
      reason: 'Execution lease expired; the side-effect outcome is unknown.',
      code: 'EXECUTION_LEASE_EXPIRED',
    };
  return null;
}

function lifecycleCandidateWhere(
  scope: ApprovalLifecycleReconciliationScope,
  now: Date,
): Prisma.SentinelApprovalWhereInput {
  return {
    ...(scope.approvalId ? { id: scope.approvalId } : {}),
    ...(scope.runId ? { runId: scope.runId } : {}),
    ...(scope.ownerId ? { ownerId: scope.ownerId } : {}),
    OR: [
      { status: 'PENDING', expiresAt: { lte: now } },
      { status: 'APPROVED', approvedExpiresAt: { lte: now } },
      { status: 'EXECUTING', leaseExpiresAt: { lte: now } },
    ],
  };
}

async function recordLifecycleEvent(
  tx: Prisma.TransactionClient,
  row: SentinelApproval,
  transition: LifecycleTransition,
): Promise<void> {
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
      kind: transition.kind,
      source: 'system',
      summary: transition.summary,
      payload: jsonValue({
        approvalId: row.id,
        toolName: row.toolName,
        from: transition.from,
        status: transition.to,
        code: transition.code,
        reason: transition.reason,
      }),
    },
  });
}

export async function reconcileApprovalLifecycleInTransaction(
  tx: Prisma.TransactionClient,
  scope: ApprovalLifecycleReconciliationScope = {},
): Promise<number> {
  const now = scope.now ?? new Date();
  const candidates = await tx.sentinelApproval.findMany({
    where: lifecycleCandidateWhere(scope, now),
    orderBy: [{ createdAt: 'asc' }],
  });
  let reconciled = 0;
  for (const row of candidates) {
    const transition = lifecycleTransition(row);
    if (!transition) continue;
    const updated = await tx.sentinelApproval.updateMany({
      where:
        row.status === 'PENDING'
          ? { id: row.id, status: 'PENDING', expiresAt: { lte: now } }
          : row.status === 'APPROVED'
            ? { id: row.id, status: 'APPROVED', approvedExpiresAt: { lte: now } }
            : { id: row.id, status: 'EXECUTING', leaseExpiresAt: { lte: now } },
      data: {
        status: transition.to,
        failureReason: transition.reason,
        ...(transition.to === 'INDETERMINATE' ? { leaseExpiresAt: null } : {}),
      },
    });
    if (updated.count !== 1) continue;
    await recordLifecycleEvent(tx, row, transition);
    reconciled += 1;
  }
  return reconciled;
}

export async function reconcileApprovalLifecycle(
  scope: ApprovalLifecycleReconciliationScope = {},
): Promise<number> {
  return prisma.$transaction((tx) => reconcileApprovalLifecycleInTransaction(tx, scope));
}

/**
 * Builds the durable approval rows for the escalations a turn held.
 *
 * Every field is server-side: the arguments are the engine's own detached copy
 * of what it refused to run, the identities come from the authenticated turn,
 * and the binding is computed here under the server secret. A client is never
 * consulted, so there is no request shape that could describe a different action
 * than the one Causelark Security actually held.
 *
 * Each row carries both identities, and they are not interchangeable (see
 * ./binding.ts). `actionDigest` is the nonce-free identity of the action: every
 * row for one action in one turn computes the same value, which is what makes
 * `UNIQUE(runId, turnId, actionDigest)` — with the `skipDuplicates` write it is
 * used with — collapse a repeated escalation into the single approval that was
 * already written, instead of minting a second independently redeemable one.
 * `argumentsHmac` is the nonce-bound authorization binding and stays exactly as
 * it was; a fresh nonce per row is what stops one row's binding from being
 * lifted onto another.
 *
 * Returns rows for `createMany`, so they commit in the same transaction as the
 * turn that proposed them: a turn cannot be recorded without its escalations, and
 * an escalation cannot exist without its turn.
 */
export function approvalRowsFromEscalations(
  identity: { runId: string; ownerId: string; turnId: string },
  escalations: readonly CauselarkSecurityEscalation[],
  now: Date,
): Prisma.SentinelApprovalCreateManyInput[] {
  return escalations.map((escalation) => {
    const bindingNonce = newBindingNonce();
    return {
      runId: identity.runId,
      ownerId: identity.ownerId,
      turnId: identity.turnId,
      callId: escalation.callId,
      toolName: escalation.toolName,
      arguments: jsonValue(escalation.input),
      signature: escalation.signature,
      actionDigest: actionDigest({
        runId: identity.runId,
        turnId: identity.turnId,
        toolName: escalation.toolName,
        arguments: escalation.input,
      }),
      argumentsHmac: approvalBinding({
        runId: identity.runId,
        ownerId: identity.ownerId,
        turnId: identity.turnId,
        toolName: escalation.toolName,
        arguments: escalation.input,
        bindingNonce,
      }),
      bindingNonce,
      riskScore: escalation.risk.score,
      riskLevel: escalation.risk.level,
      reasons: jsonValue(escalation.reasons),
      evidence: jsonValue(escalation.risk.evidence),
      policyVersion: escalation.policyVersion,
      status: 'PENDING',
      expiresAt: new Date(now.getTime() + APPROVAL_PENDING_TTL_MS),
    };
  });
}

export function toDecisionJson(row: SentinelDecisionEvent) {
  return {
    id: row.id,
    sequence: row.sequence,
    callId: row.callId,
    toolName: row.toolName,
    decision: CauselarkSecurityDecisionKind.parse(row.decision),
    riskScore: row.riskScore,
    riskLevel: CauselarkSecurityRiskLevel.parse(row.riskLevel),
    reasons: row.reasons,
    evidence: row.evidence,
    requiredApproval: row.requiredApproval,
    policyVersion: row.policyVersion,
    createdAt: row.createdAt.toISOString(),
  };
}
