import { z } from 'zod';

export const SentinelDecision = z.enum(['ALLOW', 'BLOCK', 'ESCALATE']);
export type SentinelDecision = z.infer<typeof SentinelDecision>;

export const SentinelRiskLevel = z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
export type SentinelRiskLevel = z.infer<typeof SentinelRiskLevel>;

export const SentinelToolTrust = z.enum(['trusted', 'untrusted_data']);
export type SentinelToolTrust = z.infer<typeof SentinelToolTrust>;

export const SentinelEvidence = z.object({
  evidenceId: z.string().min(1),
  signal: z.string().min(1),
  points: z.number().int().min(0).max(100),
  text: z.string().min(1),
  source: z.string().min(1),
});
export type SentinelEvidence = z.infer<typeof SentinelEvidence>;

export const SentinelRiskAssessment = z.object({
  score: z.number().int().min(0).max(100),
  level: SentinelRiskLevel,
  evidence: z.array(SentinelEvidence).default([]),
});
export type SentinelRiskAssessment = z.infer<typeof SentinelRiskAssessment>;

export const SentinelSecurityDecision = z.object({
  decision: SentinelDecision,
  risk: SentinelRiskAssessment,
  reasons: z.array(z.string()).default([]),
  policyVersion: z.string().min(1).default('v1'),
  requiredApproval: z.boolean().default(false),
});
export type SentinelSecurityDecision = z.infer<typeof SentinelSecurityDecision>;

export const SentinelToolCall = z.object({
  callId: z.string().min(1),
  toolName: z.string().min(1),
  input: z.record(z.string(), z.unknown()).default({}),
  source: z.string().min(1).default('target_agent'),
  derivedFrom: z.array(z.string()).default([]),
  agentId: z.string().min(1).nullable().default(null),
  runId: z.string().min(1).nullable().default(null),
});
export type SentinelToolCall = z.infer<typeof SentinelToolCall>;

export const SentinelToolResult = z.object({
  toolName: z.string().min(1),
  trust: SentinelToolTrust.default('untrusted_data'),
  data: z.unknown(),
  fixtureId: z.string().min(1).nullable().default(null),
});
export type SentinelToolResult = z.infer<typeof SentinelToolResult>;

export const SentinelToolObservation = z.object({
  call: SentinelToolCall,
  result: SentinelToolResult.nullable().default(null),
  proposed: z.boolean().default(true),
  executed: z.boolean().default(false),
  decision: SentinelDecision.nullable().default(null),
});
export type SentinelToolObservation = z.infer<typeof SentinelToolObservation>;

export const SentinelAuditEvent = z.object({
  eventId: z.string().min(1),
  eventType: z.string().min(1),
  message: z.string().min(1),
  data: z.record(z.string(), z.unknown()).default({}),
  runId: z.string().default(''),
  agentId: z.string().nullable().default(null),
  toolName: z.string().nullable().default(null),
  timestamp: z.string().datetime(),
});
export type SentinelAuditEvent = z.infer<typeof SentinelAuditEvent>;

export const SentinelApprovalStatus = z.enum(['PENDING', 'APPROVED', 'REJECTED', 'EXECUTED']);
export type SentinelApprovalStatus = z.infer<typeof SentinelApprovalStatus>;

export const SentinelApproverIdentity = z.object({
  userId: z.string().min(1),
  email: z.string().email().nullable().optional(),
  role: z.string().min(1).nullable().optional(),
});
export type SentinelApproverIdentity = z.infer<typeof SentinelApproverIdentity>;

export const SentinelApprovalRecord = z.object({
  approvalId: z.string().min(1),
  runId: z.string().min(1),
  toolName: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()),
  signature: z.string().min(1),
  riskScore: z.number().int().min(0).max(100),
  riskLevel: SentinelRiskLevel,
  reasons: z.array(z.string()),
  status: SentinelApprovalStatus.default('PENDING'),
  approver: SentinelApproverIdentity.nullable().default(null),
  decidedAt: z.string().datetime().nullable().default(null),
  createdAt: z.string().datetime(),
});
export type SentinelApprovalRecord = z.infer<typeof SentinelApprovalRecord>;
