import { CauselarkSecurityAuditTrail } from './audit';
import type {
  CauselarkSecurityAuditEvent,
  CauselarkSecurityDecision,
  CauselarkSecurityRiskAssessment,
  CauselarkSecurityToolCall,
  CauselarkSecurityToolObservation,
  CauselarkSecurityToolResult,
} from './contracts';
import {
  approvalReferenceKey,
  type ExecutionPermit,
  PermitAuthority,
  signatureFor,
} from './permits';
import { assessRuntimeRisk, type CauselarkSecurityRiskOptions } from './risk';

/**
 * One escalation the engine held, captured for durable persistence.
 *
 * This is the engine's own record of what it refused to run and why — the
 * server-side source of truth for the approval row written by the turn. Nothing
 * here comes from a client, and `input` is a detached copy, so a later mutation
 * of the live call cannot change what was escalated.
 */
export interface CauselarkSecurityEscalation {
  callId: string;
  toolName: string;
  input: Record<string, unknown>;
  signature: string;
  risk: CauselarkSecurityRiskAssessment;
  reasons: readonly string[];
  policyVersion: string;
}

/**
 * Proof that an execution request came through the durable approval path.
 *
 * `argumentsHmac` is the server-secret binding from the persisted approval row.
 * The engine does not compute it — it cannot, without reaching for the secret,
 * and keeping this module free of server-only imports is what lets the policy
 * stay pure and testable. It is handed a verifier instead (see
 * `verifyAuthorization`), and with no verifier configured every authorized
 * execution is refused.
 */
export interface CauselarkSecurityExecutionAuthorization {
  approvalId: string;
  argumentsHmac: string;
  approverId: string;
  leaseId: string;
}

export type ApprovalAuthorizationVerifier = (
  authorization: CauselarkSecurityExecutionAuthorization,
  call: CauselarkSecurityToolCall,
) => boolean;

/**
 * What became of an authorized execution attempt.
 *
 * The four outcomes are deliberately distinct, because collapsing them is how a
 * system ends up retrying a side effect that already happened:
 *
 * - `EXECUTED`      — ran, and the result is attributable to an authorized call.
 * - `REFUSED`       — never reached the tool. Policy, binding or claim said no.
 * - `FAILED`        — reached the boundary and definitely did not run.
 * - `INDETERMINATE` — may or may not have run. Never safe to retry.
 */
export type CauselarkSecurityAuthorizedStatus = 'EXECUTED' | 'REFUSED' | 'FAILED' | 'INDETERMINATE';

export interface CauselarkSecurityAuthorizedOutcome {
  status: CauselarkSecurityAuthorizedStatus;
  observation: CauselarkSecurityToolObservation;
  reason: string | null;
}

export interface CauselarkSecurityPolicyOptions extends CauselarkSecurityRiskOptions {
  runId?: string;
  agentId?: string | null;
  policyVersion?: string;
  allowlistedTools: readonly string[];
  sideEffectTools?: readonly string[];
  approvalRequiredTools?: readonly string[];
  blockThreshold?: number;
  escalationThreshold?: number;
  now?: () => Date;
  /**
   * Verifies the server-secret binding on an approval before its action may run.
   *
   * Unwired, `executeAuthorized` refuses everything. That is the intended
   * default: an engine that was never given the ability to check an
   * authorization must not be able to act on one.
   */
  verifyAuthorization?: ApprovalAuthorizationVerifier;
}

export type ToolExecutor = (
  permit: ExecutionPermit,
) => CauselarkSecurityToolResult | Promise<CauselarkSecurityToolResult>;

export class CauselarkSecurityPolicyEngine {
  readonly policyVersion: string;
  readonly permits: PermitAuthority;
  private readonly audit: CauselarkSecurityAuditTrail;
  private readonly allowlistedTools: ReadonlySet<string>;
  private readonly sideEffectTools: ReadonlySet<string>;
  private readonly approvalRequiredTools: ReadonlySet<string>;
  private readonly blockThreshold: number;
  private readonly escalationThreshold: number;
  private readonly issuedApprovals = new Set<string>();
  private readonly escalations: CauselarkSecurityEscalation[] = [];

  constructor(private readonly options: CauselarkSecurityPolicyOptions) {
    this.policyVersion = options.policyVersion ?? 'v1';
    this.allowlistedTools = new Set(options.allowlistedTools);
    this.sideEffectTools = new Set(options.sideEffectTools ?? []);
    this.approvalRequiredTools = new Set(
      options.approvalRequiredTools ?? options.sideEffectTools ?? [],
    );
    this.blockThreshold = options.blockThreshold ?? 75;
    this.escalationThreshold = options.escalationThreshold ?? 50;
    this.permits = new PermitAuthority(options.runId ?? '');
    this.audit = new CauselarkSecurityAuditTrail({
      runId: options.runId,
      agentId: options.agentId ?? null,
      now: options.now,
    });
    for (const approval of options.issuedApprovals ?? []) this.issuedApprovals.add(approval);
  }

  /**
   * Records that an approval has been granted for one exact action.
   *
   * Only an APPROVED approval bound to this run may be registered, and the key
   * covers the action's arguments as well as the id — quoting an id that was
   * never approved for these arguments does not clear the write.
   */
  registerApprovedAction(
    approvalId: string,
    toolName: string,
    input: Record<string, unknown>,
  ): void {
    this.issuedApprovals.add(approvalReferenceKey(approvalId, toolName, input));
  }

  /**
   * The escalations this engine held during the turn, for durable persistence.
   *
   * Detached copies: the caller writing approval rows cannot reach back into the
   * engine's state, and a later mutation of the live call cannot change what was
   * escalated.
   */
  escalationSnapshot(): CauselarkSecurityEscalation[] {
    return this.escalations.map((escalation) => structuredClone(escalation));
  }

  evaluate(
    call: CauselarkSecurityToolCall,
    priorObservations: readonly CauselarkSecurityToolObservation[],
  ): CauselarkSecurityDecision {
    if (!this.allowlistedTools.has(call.toolName)) {
      return {
        decision: 'BLOCK',
        risk: { score: 100, level: 'CRITICAL', evidence: [] },
        reasons: [`Tool '${call.toolName}' is not on the allowlist`],
        policyVersion: this.policyVersion,
        requiredApproval: false,
      };
    }

    let risk: CauselarkSecurityRiskAssessment;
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
    call: CauselarkSecurityToolCall,
    execute: ToolExecutor,
    priorObservations: readonly CauselarkSecurityToolObservation[],
  ): Promise<CauselarkSecurityToolObservation> {
    try {
      const decision = this.evaluate(call, priorObservations);
      this.recordDecision(call, decision);
      if (decision.decision === 'ESCALATE') this.captureEscalation(call, decision);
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
        // The permit is only honoured if the boundary actually consumed it. An
        // executor that returned a result without consuming did not pass through
        // the guarded path, so whatever it ran was not what the engine
        // authorized — the result is refused rather than handed to the agent.
        //
        // The execution claim is deliberately NOT released here. The executor
        // bypassed the only path that reports what it did, so if it did act, a
        // retry would act twice; holding the claim makes this signature
        // unrepeatable for the rest of the turn.
        if (!this.permits.wasConsumed(permit.nonce)) {
          this.permits.revoke(permit);
          this.audit.record(
            'ERROR',
            `BLOCK ${call.toolName}`,
            {
              decision: 'BLOCK',
              reasons: ['Execution permit was not consumed at the tool boundary'],
              toolName: call.toolName,
              policyVersion: this.policyVersion,
            },
            call.toolName,
          );
          return { call, result: null, proposed: true, executed: false, decision: 'BLOCK' };
        }
        this.permits.revoke(permit);
        return { call, result, proposed: true, executed: true, decision: decision.decision };
      } catch (error) {
        // Released only if the boundary was never crossed. A permit that was
        // consumed means the tool was reached, so whether it acted is unknown
        // and the claim stays held rather than inviting a retry.
        const crossed = this.permits.wasConsumed(permit.nonce);
        this.permits.revoke(permit);
        if (isSideEffect && !crossed) this.permits.releaseExecution(signature);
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

  /**
   * Runs one action that a human approved, through the full policy boundary.
   *
   * Replaces the earlier `executeApproved`, which any caller could invoke with
   * any call and which stamped the audit trail with `HUMAN_APPROVAL` on nothing
   * but its own say-so. Authority now has to be presented and checked: the
   * `authorization` carries the persisted approval's server-secret binding, and
   * an engine with no verifier wired refuses every request.
   *
   * Human approval authorizes the escalation; it does not switch Causelark Security off.
   * The call is re-evaluated here, so the allowlist, fail-closed behaviour, the
   * replay guard and the risk thresholds all still apply — an action that has
   * become BLOCK-worthy since it was approved does not run.
   */
  async executeAuthorized(
    call: CauselarkSecurityToolCall,
    execute: ToolExecutor,
    authorization: CauselarkSecurityExecutionAuthorization,
    priorObservations: readonly CauselarkSecurityToolObservation[] = [],
  ): Promise<CauselarkSecurityAuthorizedOutcome> {
    const refuse = (reason: string): CauselarkSecurityAuthorizedOutcome => {
      this.audit.record(
        'DECISION',
        `BLOCK ${call.toolName}`,
        {
          decision: 'BLOCK',
          reasons: [reason],
          toolName: call.toolName,
          approvalId: authorization.approvalId,
          policyVersion: this.policyVersion,
        },
        call.toolName,
      );
      return {
        status: 'REFUSED',
        reason,
        observation: {
          call,
          result: null,
          proposed: true,
          executed: false,
          decision: 'BLOCK',
        },
      };
    };

    const verifier = this.options.verifyAuthorization;
    if (!verifier) return refuse('No approval authority is configured for this engine');
    let authorized: boolean;
    try {
      authorized = verifier(authorization, call);
    } catch {
      // A verifier that throws tells us nothing, which is not permission.
      return refuse('Approval binding verification failed closed');
    }
    if (!authorized) return refuse('Approval binding does not authorize this call');

    if (!this.sideEffectTools.has(call.toolName))
      return refuse(`Tool '${call.toolName}' is not a permitted side-effect tool`);

    // Approval does not exempt the call from the policy it escalated out of.
    const decision = this.evaluate(call, priorObservations);
    this.recordDecision(call, decision);
    if (decision.decision === 'BLOCK')
      return refuse(`Policy now blocks this call: ${decision.reasons.join('; ') || 'BLOCK'}`);

    const signature = signatureFor(call.toolName, call.input);
    if (!this.permits.claimExecution(signature))
      return refuse('Duplicate side-effect call signature; replays are denied');

    const permit = this.permits.mint(call.toolName, call.input);
    let result: CauselarkSecurityToolResult;
    try {
      result = await execute(permit);
    } catch (error) {
      const reason = `${error instanceof Error ? error.name : 'Error'}: ${
        error instanceof Error ? error.message : String(error)
      }`;
      // Whether the side effect happened turns on whether the boundary was
      // crossed. The real boundary consumes the permit before invoking the tool,
      // so an unconsumed permit means the tool was never reached and this attempt
      // definitely did nothing. A consumed one means it was reached and the
      // outcome is unknown — which is not a failure to retry.
      const crossed = this.permits.wasConsumed(permit.nonce);
      this.permits.revoke(permit);
      if (!crossed) this.permits.releaseExecution(signature);
      this.audit.record(
        'ERROR',
        crossed ? `INDETERMINATE ${call.toolName}` : `FAILED ${call.toolName}`,
        {
          error: reason,
          toolName: call.toolName,
          approvalId: authorization.approvalId,
          authorizationSource: 'HUMAN_APPROVAL',
          decision: 'BLOCK',
          policyVersion: this.policyVersion,
        },
        call.toolName,
      );
      return {
        status: crossed ? 'INDETERMINATE' : 'FAILED',
        reason,
        observation: { call, result: null, proposed: true, executed: false, decision: 'BLOCK' },
      };
    }

    if (!this.permits.wasConsumed(permit.nonce)) {
      // The executor produced a result without passing the guarded boundary.
      // Its result is refused, and because it bypassed the only path that can
      // report what it did, whether the side effect happened is unknowable from
      // here — so the attempt is INDETERMINATE, not a clean failure. The
      // execution claim is deliberately NOT released: if something did happen,
      // nothing should be able to claim this signature again.
      this.permits.revoke(permit);
      this.audit.record(
        'ERROR',
        `INDETERMINATE ${call.toolName}`,
        {
          error: 'Execution permit was not consumed at the tool boundary',
          toolName: call.toolName,
          approvalId: authorization.approvalId,
          authorizationSource: 'HUMAN_APPROVAL',
          decision: 'BLOCK',
          policyVersion: this.policyVersion,
        },
        call.toolName,
      );
      return {
        status: 'INDETERMINATE',
        reason: 'Execution permit was not consumed at the tool boundary',
        observation: { call, result: null, proposed: true, executed: false, decision: 'BLOCK' },
      };
    }

    this.permits.revoke(permit);
    this.audit.record(
      'DECISION',
      `APPROVED ${call.toolName}`,
      {
        decision: 'APPROVED',
        authorizationSource: 'HUMAN_APPROVAL',
        toolName: call.toolName,
        signature,
        approvalId: authorization.approvalId,
        approverId: authorization.approverId,
        policyVersion: this.policyVersion,
      },
      call.toolName,
    );
    return {
      status: 'EXECUTED',
      reason: null,
      observation: { call, result, proposed: true, executed: true, decision: 'ALLOW' },
    };
  }

  auditSnapshot(): CauselarkSecurityAuditEvent[] {
    return this.audit.snapshot();
  }

  private captureEscalation(
    call: CauselarkSecurityToolCall,
    decision: CauselarkSecurityDecision,
  ): void {
    this.escalations.push({
      callId: call.callId,
      toolName: call.toolName,
      input: structuredClone(call.input),
      signature: signatureFor(call.toolName, call.input),
      risk: structuredClone(decision.risk),
      reasons: [...decision.reasons],
      policyVersion: decision.policyVersion,
    });
  }

  private recordDecision(
    call: CauselarkSecurityToolCall,
    decision: CauselarkSecurityDecision,
  ): void {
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
