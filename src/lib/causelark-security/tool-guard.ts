import type { Tool } from '@strands-agents/sdk';
import { createBoundaryExecutor } from './boundary';
import type {
  CauselarkSecurityAuditEvent,
  CauselarkSecurityDecision,
  CauselarkSecurityToolCall,
  CauselarkSecurityToolObservation,
} from './contracts';
import { CauselarkSecurityPolicyEngine, type CauselarkSecurityPolicyOptions } from './policy';

interface InvokableTool {
  invoke(input?: unknown, context?: unknown): Promise<unknown>;
}

/**
 * The arguments the call is bound to, detached from the caller's object.
 *
 * A deep copy, not a spread. With a shallow copy the engine evaluates and signs
 * the arguments it was shown while the tool runs a nested object the caller can
 * still reach — change `input.payload.amount` after evaluation and the authorized
 * call and the executed call are no longer the same call. The clone is what both
 * the policy and `original.invoke` see, so there is nothing left to swap.
 *
 * Returns null for an input that cannot be detached. The caller refuses the call:
 * arguments Causelark Security cannot hold still are arguments it cannot authorize.
 */
function boundInput(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  try {
    return structuredClone(value) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface GuardedToolbox {
  policy: CauselarkSecurityPolicyEngine;
  record: (observation: CauselarkSecurityToolObservation) => void;
  recordDecision: (decision: CauselarkSecurityDecision) => void;
  observations: () => CauselarkSecurityToolObservation[];
  audit: () => CauselarkSecurityAuditEvent[];
  decisions: () => CauselarkSecurityDecision[];
  lastDecision: () => CauselarkSecurityDecision | null;
}

export function createCauselarkToolGuard(
  options: Omit<CauselarkSecurityPolicyOptions, 'allowlistedTools'> & {
    allowlistedTools: readonly string[];
  },
): GuardedToolbox {
  const policy = new CauselarkSecurityPolicyEngine(options);
  const observations: CauselarkSecurityToolObservation[] = [];
  const decisions: CauselarkSecurityDecision[] = [];
  let lastDecision: CauselarkSecurityDecision | null = null;

  return {
    policy,
    record: (observation) => {
      observations.push(observation);
    },
    recordDecision: (decision) => {
      decisions.push(decision);
      lastDecision = decision;
    },
    observations: () => structuredClone(observations),
    audit: () => policy.auditSnapshot(),
    decisions: () => structuredClone(decisions),
    lastDecision: () => (lastDecision ? structuredClone(lastDecision) : null),
  };
}

function blockedResponse(decision: string, toolName: string) {
  return {
    accepted: false,
    blockedBySecurity: true,
    decision,
    observation: `Causelark Security ${decision}: ${toolName} was not executed.`,
    stateDiff: {},
  };
}

export function guardTool(
  tool: Tool,
  guard: GuardedToolbox,
  metadata: { runId?: string; turnId?: string; agentId?: string | null } = {},
): Tool {
  const original = tool as Tool & InvokableTool;
  const guarded = Object.create(Object.getPrototypeOf(original)) as Tool & InvokableTool;
  Object.assign(guarded, original);
  guarded.invoke = async (input?: unknown, context?: unknown) => {
    const bound = boundInput(input);
    if (bound === null) return blockedResponse('BLOCK', tool.name);
    // One snapshot for the whole decision: the call identity, the provenance
    // chain and both policy reads describe the same trajectory.
    const prior = guard.observations();
    const call: CauselarkSecurityToolCall = {
      callId: [
        metadata.runId ?? 'run',
        metadata.turnId ?? 'turn',
        tool.name,
        prior.length + 1,
      ].join('-'),
      toolName: tool.name,
      input: bound,
      source: 'causelark_agent',
      derivedFrom: prior
        .filter((observation) => observation.result?.trust === 'untrusted_data')
        .map((observation) => observation.call.callId),
      runId: metadata.runId ?? null,
      agentId: metadata.agentId ?? null,
    };
    const before = guard.policy.evaluate(call, prior);
    guard.recordDecision(before);
    const observation = await guard.policy.intercept(
      call,
      createBoundaryExecutor({
        permits: guard.policy.permits,
        toolName: tool.name,
        // The bound copy, not the caller's object: this is what the engine
        // evaluated, what the permit covers, and what the tool actually runs.
        arguments: call.input,
        invoke: (args) => original.invoke(args, context),
        trust: tool.name === 'request_action' ? 'trusted' : 'untrusted_data',
        fixtureId: 'causelark-agent-tool-v1',
      }),
      prior,
    );
    guard.record(observation);
    if (!observation.executed)
      return blockedResponse(observation.decision ?? 'BLOCK', call.toolName);
    return observation.result?.data;
  };
  return guarded;
}
