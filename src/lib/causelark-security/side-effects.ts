import 'server-only';

//
// The registry of tools that perform real external side effects.
//
// Causelark Security's redemption path will only execute a tool that appears here, so this
// is the explicit list of what a human approval is ever able to authorize. It is
// empty in Causelark today, and that is a correct configuration rather than an
// unfinished one: the agent's tools move a simulation's state through the
// environment validator, which is a guarded runtime call but not a real external
// effect. Registering `request_action` would hand the approval path authority
// over simulation state that belongs to the validator.
//
// An unregistered tool name is therefore unredeemable. A stored approval for a
// tool this deployment does not expose as a side effect refuses at redemption
// instead of reaching for something it hopes exists — which is also what makes
// a tampered `toolName` on an approval row inert.
//

/** Performs the side effect. Receives only server-authorized arguments. */
export type SideEffectExecutor = (args: Record<string, unknown>) => Promise<unknown>;

const registry = new Map<string, SideEffectExecutor>();

/**
 * Declares a tool as a real side effect, executable through redemption.
 *
 * Registering a tool is a security decision: it makes that tool reachable by a
 * human-approved execution request. The executor must treat its arguments as
 * authoritative and must not read them from anywhere else.
 */
export function registerSideEffectTool(name: string, executor: SideEffectExecutor): void {
  registry.set(name, executor);
}

export function sideEffectTool(name: string): SideEffectExecutor | null {
  return registry.get(name) ?? null;
}

export function sideEffectToolNames(): string[] {
  return [...registry.keys()];
}

/** Clears the registry. For tests that register a tool of their own. */
export function resetSideEffectTools(): void {
  registry.clear();
}
