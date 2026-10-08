import 'server-only';

import { NextResponse } from 'next/server';
import { loadRun } from '@/lib/business/simulation-persistence';
import { reconcileApprovalLifecycle, toApprovalRecord } from '@/lib/causelark-security/persistence';
import { prisma } from '@/lib/db';
import { requireAuth, type SessionUser } from '@/lib/require-auth';

export const dynamic = 'force-dynamic';

/**
 * The escalations a human can decide for one run.
 *
 * Owner-scoped like every other per-run endpoint: the caller must own the run,
 * and only then do they see the actions its agent proposed that the security
 * policy held for review. Approver identity is never taken from the request —
 * it is attached at decision time from the session (see the decision route).
 */
export async function GET(req: Request, { params }: { params: Promise<{ runId: string }> }) {
  let user: SessionUser;
  try {
    user = await requireAuth(req);
  } catch (res) {
    return res as Response;
  }
  const { runId } = await params;
  const run = await loadRun(runId, user.id);
  if (!run) return NextResponse.json({ error: 'Run not found' }, { status: 404 });

  await reconcileApprovalLifecycle({ runId, ownerId: user.id });
  const rows = await prisma.sentinelApproval.findMany({
    where: { runId },
    orderBy: [{ createdAt: 'asc' }],
  });
  return NextResponse.json({
    approvals: rows.map(toApprovalRecord),
  });
}
