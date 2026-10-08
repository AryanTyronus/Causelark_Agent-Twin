import 'server-only';

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { allocateEventSequence, jsonValue, loadRun } from '@/lib/business/simulation-persistence';
import {
  APPROVAL_REDEMPTION_TTL_MS,
  reconcileApprovalLifecycle,
  toApprovalRecord,
} from '@/lib/causelark-security/persistence';
import { prisma } from '@/lib/db';
import { requireAuth, type SessionUser } from '@/lib/require-auth';

export const dynamic = 'force-dynamic';

const ApprovalDecisionInput = z.object({
  decision: z.enum(['approve', 'reject']),
});

/** Run states in which an escalation may no longer be decided. */
const TERMINAL_RUN_STATUSES = new Set([
  'COMPLETED',
  'FAILED',
  'TIMEOUT',
  'ERROR',
  'LIMIT_REACHED',
  'ABORTED',
]);

/**
 * The approver's role, when the deployment's session carries one.
 *
 * Read defensively because the base session user has no `role`: an admin plugin
 * adds it. Recorded for the audit trail only — nothing here enforces a role, and
 * the absence of one is not a refusal.
 */
function approverRole(user: SessionUser): string | null {
  const role = (user as { role?: unknown }).role;
  return typeof role === 'string' && role.length > 0 ? role : null;
}

/**
 * Decide one escalation: PENDING → APPROVED or REJECTED.
 *
 * Deciding does not execute anything. An approval moves the row to APPROVED and
 * opens a bounded redemption window; running the action is a separate,
 * separately authenticated request through `redeemApproval`, which re-checks the
 * policy and claims the approval atomically. Keeping the two apart is what makes
 * "approved" mean "a human agreed" rather than "a side effect has happened".
 *
 * Security invariants held here:
 * 1. The approver identity is the Causelark session user — never a name or id
 *    from the request body. An unauthenticated caller gets 401 before any
 *    state changes.
 * 2. The caller must own the run; a valid id for someone else's run is a 404,
 *    indistinguishable from a mistyped one.
 * 3. The decision is a guarded state transition (`updateMany` gated on
 *    `status = 'PENDING'` and on the escalation's own TTL), so a double-decide,
 *    a replayed request, two concurrent approvers, or a request arriving after
 *    the escalation expired all move the row exactly zero or one times.
 * 4. The decision and the timeline event it produces commit in one transaction.
 *    A recorded approval with no visible decision, or an entry in the operator's
 *    timeline for a decision that did not take, are both states an auditor would
 *    have to resolve by guessing.
 * 5. A terminal run accepts no decisions: approving an action belonging to a run
 *    that has already finished could only authorize a side effect nothing is
 *    waiting for.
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

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { errors: { form: 'Request body must be valid JSON.' } },
      { status: 400 },
    );
  }
  const parsed = ApprovalDecisionInput.safeParse(body);
  if (!parsed.success)
    return NextResponse.json(
      { errors: { form: "decision must be 'approve' or 'reject'." } },
      { status: 400 },
    );

  const run = await loadRun(runId, user.id);
  if (!run) return NextResponse.json({ error: 'Run not found' }, { status: 404 });

  await reconcileApprovalLifecycle({ approvalId, runId, ownerId: user.id });
  const row = await prisma.sentinelApproval.findFirst({ where: { id: approvalId, runId } });
  if (!row) return NextResponse.json({ error: 'Approval not found' }, { status: 404 });

  if (TERMINAL_RUN_STATUSES.has(run.status))
    return NextResponse.json(
      { error: `Run is ${run.status}; its escalations can no longer be decided` },
      { status: 409 },
    );

  const decidedAt = new Date();
  const approve = parsed.data.decision === 'approve';

  const outcome = await prisma.$transaction(async (tx) => {
    // Guarded transition. `ownerId` is part of the predicate rather than only of
    // the `loadRun` above, so the mutation locally requires the same ownership
    // invariant the read established: an approval row that names another owner
    // cannot be moved by this caller's request even if a future lookup lost its
    // owner scope. `expiresAt` is in the WHERE clause rather than checked
    // beforehand, so an escalation that expires between the read and the write
    // is refused by the write itself instead of slipping through.
    const updated = await tx.sentinelApproval.updateMany({
      where: {
        id: approvalId,
        ownerId: user.id,
        runId,
        status: 'PENDING',
        expiresAt: { gt: decidedAt },
      },
      data: {
        status: approve ? 'APPROVED' : 'REJECTED',
        approverId: user.id,
        approverEmail: user.email ?? null,
        // Carried for the audit trail, not enforced: see the note on
        // `CauselarkSecurityApproverIdentity` about separation of duties.
        approverRole: approverRole(user),
        decidedAt,
        // An approval is a bearer authorization to perform a real side effect,
        // so it gets its own short clock. Rejections need none.
        approvedExpiresAt: approve
          ? new Date(decidedAt.getTime() + APPROVAL_REDEMPTION_TTL_MS)
          : null,
      },
    });
    if (updated.count === 0) return { decided: false as const };

    const sequence = await allocateEventSequence(tx, runId);
    await tx.simulationEvent.create({
      data: {
        runId,
        sequence,
        step: run.step,
        kind: approve ? 'causelark.security.approved' : 'causelark.security.rejected',
        source: 'operator',
        summary: approve
          ? `Operator approved the held ${row.toolName} action.`
          : `Operator rejected the held ${row.toolName} action.`,
        payload: jsonValue({
          toolName: row.toolName,
          riskScore: row.riskScore,
          approverId: user.id,
          approvalId,
        }),
      },
    });
    const after = await tx.sentinelApproval.findFirst({ where: { id: approvalId, runId } });
    return { decided: true as const, after };
  });

  if (!outcome.decided) {
    // Either already decided, or the escalation's TTL ran out. Reported apart so
    // an operator is not told a stale escalation was someone else's decision.
    const current = await prisma.sentinelApproval.findFirst({ where: { id: approvalId, runId } });
    if (current?.status === 'PENDING' || current?.status === 'EXPIRED')
      return NextResponse.json({ error: 'Approval has expired' }, { status: 409 });
    return NextResponse.json({ error: 'Approval already decided' }, { status: 409 });
  }
  if (!outcome.after) return NextResponse.json({ error: 'Approval not found' }, { status: 404 });
  return NextResponse.json({ approval: toApprovalRecord(outcome.after) });
}
