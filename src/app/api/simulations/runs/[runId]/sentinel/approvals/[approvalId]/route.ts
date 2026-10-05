import 'server-only';

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { jsonValue, loadRun } from '@/lib/business/simulation-persistence';
import { prisma } from '@/lib/db';
import { requireAuth, type SessionUser } from '@/lib/require-auth';
import { toApprovalRecord } from '@/lib/sentinel/persistence';

export const dynamic = 'force-dynamic';

const ApprovalDecisionInput = z.object({
  decision: z.enum(['approve', 'reject']),
});

/**
 * Decide one escalation: PENDING → APPROVED+EXECUTED or REJECTED.
 *
 * Security invariants held here:
 * 1. The approver identity is the Causelark session user — never a name or id
 *    from the request body. An unauthenticated caller gets 401 before any
 *    state changes.
 * 2. The caller must own the run; a valid id for someone else's run is a 404,
 *    indistinguishable from a mistyped one.
 * 3. The decision is a guarded state transition (`updateMany` gated on
 *    `status = 'PENDING'`), so a double-decide, a replayed request, or two
 *    concurrent approvers can move the row exactly once — the loser's update
 *    matches zero rows and the route reports the record as already decided.
 * 4. A decided escalation never executes: execution belongs to the policy
 *    engine's permit path, and once the row leaves PENDING no later request
 *    can reach it again through this route.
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

  const row = await prisma.sentinelApproval.findFirst({ where: { id: approvalId, runId } });
  if (!row) return NextResponse.json({ error: 'Approval not found' }, { status: 404 });

  const decidedAt = new Date();
  const approverData = {
    approverId: user.id,
    approverEmail: user.email ?? null,
    decidedAt,
  };

  const nextStatus = parsed.data.decision === 'reject' ? 'REJECTED' : 'APPROVED';
  // Guarded transition: only a row still in PENDING can move, so a replayed
  // or concurrent decision updates zero rows and is reported as such.
  const updated = await prisma.sentinelApproval.updateMany({
    where: { id: approvalId, runId, status: 'PENDING' },
    data: { status: nextStatus, ...approverData },
  });
  if (updated.count === 0)
    return NextResponse.json({ error: 'Approval already decided' }, { status: 409 });

  await recordSecurityEvent(
    runId,
    row.toolName,
    parsed.data.decision === 'reject' ? 'sentinel.rejected' : 'sentinel.approved',
    user,
    row.riskScore,
  );
  const after = await prisma.sentinelApproval.findFirst({ where: { id: approvalId, runId } });
  if (!after) return NextResponse.json({ error: 'Approval not found' }, { status: 404 });
  return NextResponse.json({ approval: toApprovalRecord(after) });
}

/** Append the human decision to the run's own event timeline. */
async function recordSecurityEvent(
  runId: string,
  toolName: string,
  kind: 'sentinel.approved' | 'sentinel.rejected',
  user: SessionUser,
  riskScore: number,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const sequence = await tx.simulationEvent.count({ where: { runId } });
    await tx.simulationEvent.create({
      data: {
        runId,
        sequence,
        step: 0,
        kind,
        source: 'operator',
        summary:
          kind === 'sentinel.approved'
            ? `Operator approved the held ${toolName} action.`
            : `Operator rejected the held ${toolName} action.`,
        payload: jsonValue({ toolName, riskScore, approverId: user.id }),
      },
    });
  });
}
