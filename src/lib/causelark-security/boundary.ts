import type { CauselarkSecurityToolResult, CauselarkSecurityToolTrust } from './contracts';
import type { ExecutionPermit, PermitAuthority } from './permits';

/**
 * The one place a permit is turned into an actual tool invocation.
 *
 * Both execution paths — the agent's guarded tools and the redemption of a
 * human-approved action — run through this, so "the executor consumes the permit
 * before the tool runs, and runs exactly the arguments the permit covers" is a
 * single piece of code rather than a convention each call site re-implements.
 * The engine independently verifies afterwards that consumption happened, so an
 * executor wired up without this helper fails closed instead of running
 * unauthorized arguments.
 */

/** Raised when a permit does not authorize the call at the boundary. */
export class PermitRejectedError extends Error {
  constructor(toolName: string) {
    super(`Causelark Security permit was rejected at the ${toolName} boundary.`);
    this.name = 'PermitRejectedError';
  }
}

export interface BoundaryOptions {
  permits: PermitAuthority;
  toolName: string;
  /**
   * The server-authorized arguments — the only ones that may reach the tool.
   *
   * Passed to `invoke` explicitly rather than captured from an enclosing scope,
   * so the arguments the permit was minted over and the arguments the tool runs
   * cannot drift apart.
   */
  arguments: Record<string, unknown>;
  invoke: (args: Record<string, unknown>) => Promise<unknown>;
  trust: CauselarkSecurityToolTrust;
  fixtureId: string;
}

export function createBoundaryExecutor(
  options: BoundaryOptions,
): (permit: ExecutionPermit) => Promise<CauselarkSecurityToolResult> {
  return async (permit) => {
    // Verify-and-burn, before anything happens. Consuming first is what makes
    // "the permit was consumed" mean "the tool was reached": if this throws, no
    // side effect was attempted.
    if (!options.permits.consume(permit, options.toolName, options.arguments))
      throw new PermitRejectedError(options.toolName);
    const data = await options.invoke(options.arguments);
    return {
      toolName: options.toolName,
      trust: options.trust,
      data,
      fixtureId: options.fixtureId,
    };
  };
}
