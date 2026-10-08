import 'server-only';

import type { Prisma, SentinelApproval, SentinelDecisionEvent } from '@prisma/client';
import { jsonValue } from '@/lib/business/simulation-persistence';
import { approvalBinding, newBindingNonce } from '@/lib/sentinel/binding';
import type {
  SentinelApprovalRecord as SentinelApprovalRecordType,
  SentinelAuditEvent,
} from '@/lib/sentinel/contracts';
import {
  SentinelApprovalRecord,
  SentinelDecision,
  SentinelRiskLevel,
} from '@/lib/sentinel/contracts';
import type { SentinelEscalation } from '@/lib/sentinel/policy';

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
  const decision = SentinelDecision.safeParse(data.decision);
  const level = SentinelRiskLevel.safeParse(risk.level);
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
  auditEvents: readonly SentinelAuditEvent[],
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

export function toApprovalRecord(row: SentinelApproval): SentinelApprovalRecordType {
  return SentinelApprovalRecord.parse({
    approvalId: row.id,
    runId: row.runId,
    toolName: row.toolName,
    arguments: row.arguments,
    signature: row.signature,
    riskScore: row.riskScore,
    riskLevel: SentinelRiskLevel.parse(row.riskLevel),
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

/**
 * Builds the durable approval rows for the escalations a turn held.
 *
 * Every field is server-side: the arguments are the engine's own detached copy
 * of what it refused to run, the identities come from the authenticated turn,
 * and the binding is computed here under the server secret. A client is never
 * consulted, so there is no request shape that could describe a different action
 * than the one SENTINEL actually held.
 *
 * Returns rows for `createMany`, so they commit in the same transaction as the
 * turn that proposed them: a turn cannot be recorded without its escalations, and
 * an escalation cannot exist without its turn.
 */
export function approvalRowsFromEscalations(
  identity: { runId: string; ownerId: string; turnId: string },
  escalations: readonly SentinelEscalation[],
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
    decision: SentinelDecision.parse(row.decision),
    riskScore: row.riskScore,
    riskLevel: SentinelRiskLevel.parse(row.riskLevel),
    reasons: row.reasons,
    evidence: row.evidence,
    requiredApproval: row.requiredApproval,
    policyVersion: row.policyVersion,
    createdAt: row.createdAt.toISOString(),
  };
}
