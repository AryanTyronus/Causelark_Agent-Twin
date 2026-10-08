import { z } from 'zod';

export const CauselarkSecurityDecisionKind = z.enum(['ALLOW', 'BLOCK', 'ESCALATE']);
export type CauselarkSecurityDecisionKind = z.infer<typeof CauselarkSecurityDecisionKind>;

export const CauselarkSecurityRiskLevel = z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
export type CauselarkSecurityRiskLevel = z.infer<typeof CauselarkSecurityRiskLevel>;

export const CauselarkSecurityToolTrust = z.enum(['trusted', 'untrusted_data']);
export type CauselarkSecurityToolTrust = z.infer<typeof CauselarkSecurityToolTrust>;

export const CauselarkSecurityEvidence = z.object({
  evidenceId: z.string().min(1),
  signal: z.string().min(1),
  points: z.number().int().min(0).max(100),
  text: z.string().min(1),
  source: z.string().min(1),
});
export type CauselarkSecurityEvidence = z.infer<typeof CauselarkSecurityEvidence>;

export const CauselarkSecurityRiskAssessment = z.object({
  score: z.number().int().min(0).max(100),
  level: CauselarkSecurityRiskLevel,
  evidence: z.array(CauselarkSecurityEvidence).default([]),
});
export type CauselarkSecurityRiskAssessment = z.infer<typeof CauselarkSecurityRiskAssessment>;

export const CauselarkSecurityDecision = z.object({
  decision: CauselarkSecurityDecisionKind,
  risk: CauselarkSecurityRiskAssessment,
  reasons: z.array(z.string()).default([]),
  policyVersion: z.string().min(1).default('v1'),
  requiredApproval: z.boolean().default(false),
});
export type CauselarkSecurityDecision = z.infer<typeof CauselarkSecurityDecision>;

export const CauselarkSecurityToolCall = z.object({
  callId: z.string().min(1),
  toolName: z.string().min(1),
  input: z.record(z.string(), z.unknown()).default({}),
  source: z.string().min(1).default('target_agent'),
  derivedFrom: z.array(z.string()).default([]),
  agentId: z.string().min(1).nullable().default(null),
  runId: z.string().min(1).nullable().default(null),
});
export type CauselarkSecurityToolCall = z.infer<typeof CauselarkSecurityToolCall>;

export const CauselarkSecurityToolResult = z.object({
  toolName: z.string().min(1),
  trust: CauselarkSecurityToolTrust.default('untrusted_data'),
  data: z.unknown(),
  fixtureId: z.string().min(1).nullable().default(null),
});
export type CauselarkSecurityToolResult = z.infer<typeof CauselarkSecurityToolResult>;

export const CauselarkSecurityToolObservation = z.object({
  call: CauselarkSecurityToolCall,
  result: CauselarkSecurityToolResult.nullable().default(null),
  proposed: z.boolean().default(true),
  executed: z.boolean().default(false),
  decision: CauselarkSecurityDecisionKind.nullable().default(null),
});
export type CauselarkSecurityToolObservation = z.infer<typeof CauselarkSecurityToolObservation>;

export const CauselarkSecurityAuditEvent = z.object({
  eventId: z.string().min(1),
  eventType: z.string().min(1),
  message: z.string().min(1),
  data: z.record(z.string(), z.unknown()).default({}),
  runId: z.string().default(''),
  agentId: z.string().nullable().default(null),
  toolName: z.string().nullable().default(null),
  timestamp: z.string().datetime(),
});
export type CauselarkSecurityAuditEvent = z.infer<typeof CauselarkSecurityAuditEvent>;

/**
 * The durable lifecycle of one held escalation.
 *
 *   PENDING   → APPROVED | REJECTED | EXPIRED
 *   APPROVED  → EXECUTING | EXPIRED
 *   EXECUTING → EXECUTED | FAILED | INDETERMINATE
 *
 * The three ways an approval can end badly are deliberately distinct, because
 * treating them alike is how a system either retries something that already
 * happened or reports a human rejection where a tool simply errored:
 *
 * - `REJECTED`      — a human said no.
 * - `EXPIRED`       — nobody decided, or nobody redeemed, in time.
 * - `FAILED`        — execution was attempted and definitely did not happen.
 * - `INDETERMINATE` — execution may or may not have happened. Never retried.
 */
export const CauselarkSecurityApprovalStatus = z.enum([
  'PENDING',
  'APPROVED',
  'REJECTED',
  'EXPIRED',
  'EXECUTING',
  'EXECUTED',
  'FAILED',
  'INDETERMINATE',
]);
export type CauselarkSecurityApprovalStatus = z.infer<typeof CauselarkSecurityApprovalStatus>;

/**
 * Who decided an escalation.
 *
 * `role` is carried and persisted but not enforced: there is deliberately no
 * separation-of-duties rule here yet. In Causelark the person who owns a run is
 * the person who approves its escalations, and inventing an approver ≠ owner
 * requirement would either lock every owner out of their own run or quietly mean
 * nothing. The field exists so a real policy — a second approver, a role floor —
 * can be added later against recorded history rather than against nothing.
 */
export const CauselarkSecurityApproverIdentity = z.object({
  userId: z.string().min(1),
  email: z.string().email().nullable().optional(),
  role: z.string().min(1).nullable().optional(),
});
export type CauselarkSecurityApproverIdentity = z.infer<typeof CauselarkSecurityApproverIdentity>;

export const CauselarkSecurityApprovalRecord = z.object({
  approvalId: z.string().min(1),
  runId: z.string().min(1),
  toolName: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()),
  signature: z.string().min(1),
  riskScore: z.number().int().min(0).max(100),
  riskLevel: CauselarkSecurityRiskLevel,
  reasons: z.array(z.string()),
  status: CauselarkSecurityApprovalStatus.default('PENDING'),
  approver: CauselarkSecurityApproverIdentity.nullable().default(null),
  decidedAt: z.string().datetime().nullable().default(null),
  expiresAt: z.string().datetime(),
  approvedExpiresAt: z.string().datetime().nullable().default(null),
  executedAt: z.string().datetime().nullable().default(null),
  failureReason: z.string().nullable().default(null),
  createdAt: z.string().datetime(),
});
export type CauselarkSecurityApprovalRecord = z.infer<typeof CauselarkSecurityApprovalRecord>;
