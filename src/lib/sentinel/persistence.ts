import 'server-only';

import type { Prisma, SentinelApproval, SentinelDecisionEvent } from '@prisma/client';
import { jsonValue } from '@/lib/business/simulation-persistence';
import type {
  SentinelApprovalRecord as SentinelApprovalRecordType,
  SentinelAuditEvent,
} from '@/lib/sentinel/contracts';
import {
  SentinelApprovalRecord,
  SentinelDecision,
  SentinelRiskLevel,
} from '@/lib/sentinel/contracts';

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
    requiredApproval: false,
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
    createdAt: row.createdAt.toISOString(),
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
