import type {
  SentinelApprovalRecord,
  SentinelRiskAssessment,
  SentinelToolCall,
  SentinelToolResult,
} from './contracts';
import { SentinelApproverIdentity, type SentinelApproverIdentity as SentinelApprover } from './contracts';
import type { ToolExecutor } from './policy';
import { SentinelPolicyEngine } from './policy';
import { signatureFor } from './permits';

export class SentinelApprovalManager {
  private readonly pending = new Map<string, SentinelApprovalRecord>();
  private readonly records = new Map<string, SentinelApprovalRecord>();
  private sequence = 0;

  constructor(
    private readonly policy: SentinelPolicyEngine,
    private readonly options: { runId: string; now?: () => Date } = { runId: '' },
  ) {}

  recordEscalation(
    call: SentinelToolCall,
    risk: SentinelRiskAssessment,
    reasons: readonly string[],
  ): SentinelApprovalRecord {
    this.sequence += 1;
    const approvalId = `approval-${this.sequence}`;
    const record: SentinelApprovalRecord = {
      approvalId,
      runId: this.options.runId || call.runId || '',
      toolName: call.toolName,
      arguments: { ...call.input },
      signature: signatureFor(call.toolName, call.input),
      riskScore: risk.score,
      riskLevel: risk.level,
      reasons: [...reasons],
      status: 'PENDING',
      approver: null,
      decidedAt: null,
      createdAt: (this.options.now ?? (() => new Date()))().toISOString(),
    };
    this.pending.set(approvalId, record);
    this.records.set(approvalId, record);
    this.policy.registerIssuedApproval(approvalId);
    return structuredClone(record);
  }

  listPending(): SentinelApprovalRecord[] {
    return [...this.pending.values()].map((record) => structuredClone(record));
  }

  async approve(
    approvalId: string,
    approver: SentinelApprover,
    execute: ToolExecutor,
  ): Promise<SentinelToolResult | null> {
    const parsedApprover = SentinelApproverIdentity.parse(approver);
    const record = this.pending.get(approvalId);
    if (!record || record.status !== 'PENDING') return null;
    if (record.runId !== this.options.runId) return null;

    record.status = 'APPROVED';
    record.approver = parsedApprover;
    record.decidedAt = (this.options.now ?? (() => new Date()))().toISOString();

    const observation = await this.policy.executeApproved(
      {
        callId: `approval-${record.approvalId}`,
        toolName: record.toolName,
        input: record.arguments,
        source: 'human_approval',
        derivedFrom: [],
        agentId: null,
        runId: record.runId,
      },
      execute,
    );

    this.pending.delete(approvalId);
    if (observation.executed && observation.result) {
      record.status = 'EXECUTED';
      return observation.result;
    }
    record.status = 'REJECTED';
    return null;
  }

  reject(approvalId: string, approver: SentinelApprover): boolean {
    const parsedApprover = SentinelApproverIdentity.parse(approver);
    const record = this.pending.get(approvalId);
    if (!record || record.status !== 'PENDING') return false;
    this.pending.delete(approvalId);
    record.status = 'REJECTED';
    record.approver = parsedApprover;
    record.decidedAt = (this.options.now ?? (() => new Date()))().toISOString();
    return true;
  }

  get(approvalId: string): SentinelApprovalRecord | null {
    const record = this.records.get(approvalId);
    return record ? structuredClone(record) : null;
  }
}
