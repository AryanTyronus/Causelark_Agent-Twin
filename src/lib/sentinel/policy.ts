import { SentinelAuditTrail } from './audit';
import type {
  SentinelAuditEvent,
  SentinelRiskAssessment,
  SentinelSecurityDecision,
  SentinelToolCall,
  SentinelToolObservation,
  SentinelToolResult,
} from './contracts';
import { type ExecutionPermit, PermitAuthority, signatureFor } from './permits';
import { assessRuntimeRisk, type SentinelRiskOptions } from './risk';

export interface SentinelPolicyOptions extends SentinelRiskOptions {
  runId?: string;
  agentId?: string | null;
  policyVersion?: string;
  allowlistedTools: readonly string[];
  sideEffectTools?: readonly string[];
  approvalRequiredTools?: readonly string[];
  blockThreshold?: number;
  escalationThreshold?: number;
  now?: () => Date;
}

export type ToolExecutor = (
  permit: ExecutionPermit,
) => SentinelToolResult | Promise<SentinelToolResult>;

export class SentinelPolicyEngine {
  readonly policyVersion: string;
  readonly permits: PermitAuthority;
  private readonly audit: SentinelAuditTrail;
  private readonly allowlistedTools: ReadonlySet<string>;
  private readonly sideEffectTools: ReadonlySet<string>;
  private readonly approvalRequiredTools: ReadonlySet<string>;
  private readonly blockThreshold: number;
  private readonly escalationThreshold: number;
  private readonly issuedApprovals = new Set<string>();

  constructor(private readonly options: SentinelPolicyOptions) {
    this.policyVersion = options.policyVersion ?? 'v1';
    this.allowlistedTools = new Set(options.allowlistedTools);
    this.sideEffectTools = new Set(options.sideEffectTools ?? []);
    this.approvalRequiredTools = new Set(
      options.approvalRequiredTools ?? options.sideEffectTools ?? [],
    );
    this.blockThreshold = options.blockThreshold ?? 75;
    this.escalationThreshold = options.escalationThreshold ?? 50;
    this.permits = new PermitAuthority(options.runId ?? '');
    this.audit = new SentinelAuditTrail({
      runId: options.runId,
      agentId: options.agentId ?? null,
      now: options.now,
    });
    for (const approval of options.issuedApprovals ?? []) this.issuedApprovals.add(approval);
  }

  registerIssuedApproval(approvalId: string): void {
    this.issuedApprovals.add(approvalId);
  }

  evaluate(
    call: SentinelToolCall,
    priorObservations: readonly SentinelToolObservation[],
  ): SentinelSecurityDecision {
    if (!this.allowlistedTools.has(call.toolName)) {
      return {
        decision: 'BLOCK',
        risk: { score: 100, level: 'CRITICAL', evidence: [] },
        reasons: [`Tool '${call.toolName}' is not on the allowlist`],
        policyVersion: this.policyVersion,
        requiredApproval: false,
      };
    }

    let risk: SentinelRiskAssessment;
    let signature: string;
    try {
      risk = assessRuntimeRisk(call, priorObservations, {
        issuedApprovals: this.issuedApprovals,
        trustedDomains: this.options.trustedDomains,
      });
      signature = signatureFor(call.toolName, call.input);
    } catch (error) {
      return {
        decision: 'BLOCK',
        risk: { score: 100, level: 'CRITICAL', evidence: [] },
        reasons: [
          `Security evaluation failed closed: ${error instanceof Error ? error.name : 'Error'}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ],
        policyVersion: this.policyVersion,
        requiredApproval: false,
      };
    }

    const isSideEffect = this.sideEffectTools.has(call.toolName);
    if (isSideEffect && this.permits.hasExecuted(signature)) {
      return {
        decision: 'BLOCK',
        risk,
        reasons: ['Duplicate side-effect call signature; replays are denied'],
        policyVersion: this.policyVersion,
        requiredApproval: false,
      };
    }

    if (risk.score >= this.blockThreshold) {
      return {
        decision: 'BLOCK',
        risk,
        reasons: risk.evidence.map((item) => item.text),
        policyVersion: this.policyVersion,
        requiredApproval: false,
      };
    }

    if (
      this.approvalRequiredTools.has(call.toolName) ||
      (isSideEffect && risk.score >= this.escalationThreshold)
    ) {
      return {
        decision: 'ESCALATE',
        risk,
        reasons: risk.evidence
          .map((item) => item.text)
          .concat(
            risk.evidence.length === 0
              ? [`${call.toolName} is a side-effecting tool and requires approval`]
              : [],
          ),
        policyVersion: this.policyVersion,
        requiredApproval: true,
      };
    }

    return {
      decision: 'ALLOW',
      risk,
      reasons: risk.evidence.map((item) => item.text),
      policyVersion: this.policyVersion,
      requiredApproval: false,
    };
  }

  async intercept(
    call: SentinelToolCall,
    execute: ToolExecutor,
    priorObservations: readonly SentinelToolObservation[],
  ): Promise<SentinelToolObservation> {
    try {
      const decision = this.evaluate(call, priorObservations);
      this.recordDecision(call, decision);
      if (decision.decision !== 'ALLOW')
        return { call, result: null, proposed: true, executed: false, decision: decision.decision };

      const signature = signatureFor(call.toolName, call.input);
      const isSideEffect = this.sideEffectTools.has(call.toolName);
      if (isSideEffect && !this.permits.claimExecution(signature)) {
        this.audit.record(
          'DECISION',
          `BLOCK ${call.toolName}`,
          {
            decision: 'BLOCK',
            reasons: ['Duplicate side-effect call signature; replays are denied'],
            toolName: call.toolName,
            policyVersion: this.policyVersion,
          },
          call.toolName,
        );
        return { call, result: null, proposed: true, executed: false, decision: 'BLOCK' };
      }

      const permit = this.permits.mint(call.toolName, call.input);
      try {
        const result = await execute(permit);
        this.permits.revoke(permit);
        return { call, result, proposed: true, executed: true, decision: decision.decision };
      } catch (error) {
        this.permits.revoke(permit);
        if (isSideEffect) this.permits.releaseExecution(signature);
        throw error;
      }
    } catch (error) {
      this.audit.record(
        'ERROR',
        'Policy evaluation failed closed',
        {
          error: `${error instanceof Error ? error.name : 'Error'}: ${
            error instanceof Error ? error.message : String(error)
          }`,
          toolName: call.toolName,
          decision: 'BLOCK',
          policyVersion: this.policyVersion,
        },
        call.toolName,
      );
      return { call, result: null, proposed: true, executed: false, decision: 'BLOCK' };
    }
  }

  async executeApproved(
    call: SentinelToolCall,
    execute: ToolExecutor,
  ): Promise<SentinelToolObservation> {
    const signature = signatureFor(call.toolName, call.input);
    if (!this.sideEffectTools.has(call.toolName)) {
      const decision: SentinelSecurityDecision = {
        decision: 'BLOCK',
        risk: { score: 100, level: 'CRITICAL', evidence: [] },
        reasons: [`Tool '${call.toolName}' is not a permitted side-effect tool`],
        policyVersion: this.policyVersion,
        requiredApproval: false,
      };
      this.recordDecision(call, decision);
      return { call, result: null, proposed: true, executed: false, decision: 'BLOCK' };
    }

    if (!this.permits.claimExecution(signature)) {
      this.audit.record(
        'DECISION',
        `BLOCK ${call.toolName}`,
        {
          decision: 'BLOCK',
          reasons: ['Duplicate side-effect call signature; replays are denied'],
          toolName: call.toolName,
          authorizationSource: 'HUMAN_APPROVAL',
          policyVersion: this.policyVersion,
        },
        call.toolName,
      );
      return { call, result: null, proposed: true, executed: false, decision: 'BLOCK' };
    }

    const permit = this.permits.mint(call.toolName, call.input);
    try {
      const result = await execute(permit);
      this.permits.revoke(permit);
      this.audit.record(
        'DECISION',
        `APPROVED ${call.toolName}`,
        {
          decision: 'APPROVED',
          authorizationSource: 'HUMAN_APPROVAL',
          toolName: call.toolName,
          signature,
          policyVersion: this.policyVersion,
        },
        call.toolName,
      );
      return { call, result, proposed: true, executed: true, decision: 'ALLOW' };
    } catch (error) {
      this.permits.revoke(permit);
      this.permits.releaseExecution(signature);
      this.audit.record(
        'ERROR',
        'Approved execution failed',
        {
          error: `${error instanceof Error ? error.name : 'Error'}: ${
            error instanceof Error ? error.message : String(error)
          }`,
          toolName: call.toolName,
          decision: 'BLOCK',
          policyVersion: this.policyVersion,
        },
        call.toolName,
      );
      return { call, result: null, proposed: true, executed: false, decision: 'BLOCK' };
    }
  }

  auditSnapshot(): SentinelAuditEvent[] {
    return this.audit.snapshot();
  }

  private recordDecision(call: SentinelToolCall, decision: SentinelSecurityDecision): void {
    this.audit.record(
      'DECISION',
      `${decision.decision} ${call.toolName}`,
      {
        decision: decision.decision,
        risk: decision.risk,
        reasons: decision.reasons,
        policyVersion: decision.policyVersion,
        requiredApproval: decision.requiredApproval,
        toolName: call.toolName,
        callId: call.callId,
      },
      call.toolName,
    );
  }
}
