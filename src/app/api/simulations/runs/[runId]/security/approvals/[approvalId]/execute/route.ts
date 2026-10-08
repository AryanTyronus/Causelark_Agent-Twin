import 'server-only';

import { NextResponse } from 'next/server';
import { loadRun } from '@/lib/business/simulation-persistence';
import { type RedemptionResult, redeemApproval } from '@/lib/causelark-security/redeem';
import { requireAuth, type SessionUser } from '@/lib/require-auth';

export const dynamic = 'force-dynamic';

/**
 * HTTP status for each refusal cause.
 *
 * Mapped by cause rather than by a single catch-all so an operator can tell a
 * stale approval from a tampered one, and so a replay reads as a conflict rather
 * than as a server fault. Anything unknown would be a bug, not a client error.
 */
const STATUS_BY_CODE: Record<RedemptionResult['code'], number> = {
  EXECUTED: 200,
  NOT_FOUND: 404,
  INVALID_STATE: 409,
  EXPIRED: 410,
  RUN_NOT_EXECUTABLE: 409,
  BINDING_INVALID: 409,
  TOOL_NOT_EXECUTABLE: 409,
  ALREADY_REDEEMED: 409,
  POLICY_REFUSED: 403,
  EXECUTION_FAILED: 502,
  OUTCOME_UNKNOWN: 500,
};

/**
 * Execute one approved escalation.
 *
 * The request names an approval and nothing else. Every detail of what runs —
 * the tool, the arguments, the approver, the binding — is read from the
 * persisted approval row inside `redeemApproval`; there is no field here through
 * which a caller could describe a different action, and no body is read at all.
 *
 * Separate from the decision endpoint on purpose. Approving records that a human
 * agreed; this redeems that agreement, once, under a fresh policy evaluation and
 * an atomic claim.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ runId: string; approvalId: string }> },
) {
  let user: SessionUser;
  try {
    user = await requireAuth(req);
  } catch (res) {
    return res as Response;
  }
  const { runId, approvalId } = await params;

  // Owner-scoped, and checked before the approval is touched: another user's run
  // is a 404 here exactly as it is everywhere else. `redeemApproval` scopes by
  // owner again in its own claim, so this is the outer of two independent checks
  // rather than the only one.
  const run = await loadRun(runId, user.id);
  if (!run) return NextResponse.json({ error: 'Run not found' }, { status: 404 });

  const outcome = await redeemApproval(approvalId, user, { runId });
  // An approval belonging to a different run of the same owner must not execute
  // through this run's URL.
  if (outcome.code === 'NOT_FOUND')
    return NextResponse.json({ error: 'Approval not found' }, { status: 404 });

  const status = STATUS_BY_CODE[outcome.code] ?? 500;
  if (outcome.status === 'EXECUTED')
    return NextResponse.json(
      { approvalId: outcome.approvalId, status: outcome.status, result: outcome.result },
      { status },
    );
  return NextResponse.json(
    {
      approvalId: outcome.approvalId,
      status: outcome.status,
      code: outcome.code,
      error: outcome.reason ?? 'Approval was not executed.',
    },
    { status },
  );
}
