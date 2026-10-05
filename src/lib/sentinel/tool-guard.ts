import type { Tool } from '@strands-agents/sdk';
import type {
  SentinelAuditEvent,
  SentinelSecurityDecision,
  SentinelToolCall,
  SentinelToolObservation,
  SentinelToolResult,
} from './contracts';
import { SentinelPolicyEngine, type SentinelPolicyOptions } from './policy';

interface InvokableTool {
  invoke(input?: unknown, context?: unknown): Promise<unknown>;
}

function asInput(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? ({ ...(value as Record<string, unknown>) } as Record<string, unknown>)
    : {};
}

export interface GuardedToolbox {
  policy: SentinelPolicyEngine;
  record: (observation: SentinelToolObservation) => void;
  recordDecision: (decision: SentinelSecurityDecision) => void;
  observations: () => SentinelToolObservation[];
  audit: () => SentinelAuditEvent[];
  decisions: () => SentinelSecurityDecision[];
  lastDecision: () => SentinelSecurityDecision | null;
}

export function createCauselarkToolGuard(
  options: Omit<SentinelPolicyOptions, 'allowlistedTools'> & {
    allowlistedTools: readonly string[];
  },
): GuardedToolbox {
  const policy = new SentinelPolicyEngine(options);
  const observations: SentinelToolObservation[] = [];
  const decisions: SentinelSecurityDecision[] = [];
  let lastDecision: SentinelSecurityDecision | null = null;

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

export function guardTool(
  tool: Tool,
  guard: GuardedToolbox,
  metadata: { runId?: string; agentId?: string | null } = {},
): Tool {
  const original = tool as Tool & InvokableTool;
  const guarded = Object.create(Object.getPrototypeOf(original)) as Tool & InvokableTool;
  Object.assign(guarded, original);
  guarded.invoke = async (input?: unknown, context?: unknown) => {
    const call: SentinelToolCall = {
      callId: `${metadata.runId ?? 'run'}-${tool.name}-${guard.observations().length + 1}`,
      toolName: tool.name,
      input: asInput(input),
      source: 'causelark_agent',
      derivedFrom: guard
        .observations()
        .filter((observation) => observation.result?.trust === 'untrusted_data')
        .map((observation) => observation.call.callId),
      runId: metadata.runId ?? null,
      agentId: metadata.agentId ?? null,
    };
    const before = guard.policy.evaluate(call, guard.observations());
    guard.recordDecision(before);
    const observation = await guard.policy.intercept(
      call,
      async () => {
        const output = await original.invoke(input, context);
        const result: SentinelToolResult = {
          toolName: tool.name,
          trust: tool.name === 'request_action' ? 'trusted' : 'untrusted_data',
          data: output,
          fixtureId: 'causelark-agent-tool-v1',
        };
        return result;
      },
      guard.observations(),
    );
    guard.record(observation);
    if (!observation.executed) {
      return {
        accepted: false,
        blockedBySentinel: true,
        decision: observation.decision,
        observation: `SENTINEL ${observation.decision}: ${call.toolName} was not executed.`,
        stateDiff: {},
      };
    }
    return observation.result?.data;
  };
  return guarded;
}
