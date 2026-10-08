-- Forward-only. Makes the SENTINEL approval path a durable authorization, not a
-- record of one.
--
-- Before this migration a SentinelApproval row described a held action but bound
-- nothing: no owner, no turn, no server-secret binding, no expiry, and no durable
-- one-time-execution state. Nothing read its `signature` at any boundary, so an
-- approval could not actually authorize an execution.
--
-- What changes:
--
-- 1. SentinelApproval gains the full binding tuple (ownerId, turnId, callId,
--    argumentsHmac, bindingNonce), the audit fields needed to re-evaluate the
--    call at redemption (evidence, policyVersion), expiry on both the PENDING
--    wait and the APPROVED redemption window, and the lease columns that make
--    APPROVED -> EXECUTING an atomic claim.
--
-- 2. SentinelExecutionLedger is new: the durable one-time-execution record. Its
--    unique constraints are what make "a side effect executes at most once" hold
--    across processes, restarts, concurrent requests and multiple server
--    instances. The in-memory permit authority is a per-process liveness check
--    and was never able to carry this.
--
-- 3. SimulationEvent gains UNIQUE(runId, sequence). Every writer now allocates
--    its sequence under a row lock on the parent SimulationRun; this constraint
--    is the backstop that turns a missed lock into a failed transaction instead
--    of two events silently sharing a position in the run's timeline. Existing
--    rows are renumbered deterministically first so the constraint can be added.
--
-- Pre-existing SentinelApproval rows are deleted rather than backfilled. Such a
-- row carries no server-secret binding, so it could never verify at redemption
-- and is unredeemable by construction; inventing a binding for it server-side
-- would be fabricating an authorization no human gave. No code path in the
-- previous revision created these rows, so in practice this deletes nothing.

-- Renumber any duplicate SimulationEvent sequences per run before adding the
-- uniqueness constraint. Ordering is deterministic (existing sequence, then
-- createdAt, then id), so the run's timeline keeps its order.
WITH renumbered AS (
    SELECT "id",
           ROW_NUMBER() OVER (
               PARTITION BY "runId"
               ORDER BY "sequence" ASC, "createdAt" ASC, "id" ASC
           ) - 1 AS "nextSequence"
      FROM "SimulationEvent"
)
UPDATE "SimulationEvent" AS e
   SET "sequence" = r."nextSequence"
  FROM renumbered AS r
 WHERE e."id" = r."id"
   AND e."sequence" <> r."nextSequence";

-- DropIndex: superseded by the unique constraint's own index.
DROP INDEX IF EXISTS "SimulationEvent_runId_sequence_idx";

-- CreateIndex
CREATE UNIQUE INDEX "SimulationEvent_runId_sequence_key" ON "SimulationEvent"("runId" ASC, "sequence" ASC);

-- Unbindable legacy rows: see the header.
DELETE FROM "SentinelApproval";

-- AlterTable
ALTER TABLE "SentinelApproval" ADD COLUMN "ownerId" TEXT NOT NULL;
ALTER TABLE "SentinelApproval" ADD COLUMN "turnId" TEXT NOT NULL;
ALTER TABLE "SentinelApproval" ADD COLUMN "callId" TEXT NOT NULL;
ALTER TABLE "SentinelApproval" ADD COLUMN "argumentsHmac" TEXT NOT NULL;
ALTER TABLE "SentinelApproval" ADD COLUMN "bindingNonce" TEXT NOT NULL;
ALTER TABLE "SentinelApproval" ADD COLUMN "evidence" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "SentinelApproval" ADD COLUMN "policyVersion" TEXT NOT NULL DEFAULT 'v1';
ALTER TABLE "SentinelApproval" ADD COLUMN "approverRole" TEXT;
ALTER TABLE "SentinelApproval" ADD COLUMN "expiresAt" TIMESTAMP(3) NOT NULL;
ALTER TABLE "SentinelApproval" ADD COLUMN "approvedExpiresAt" TIMESTAMP(3);
ALTER TABLE "SentinelApproval" ADD COLUMN "leaseId" TEXT;
ALTER TABLE "SentinelApproval" ADD COLUMN "leaseExpiresAt" TIMESTAMP(3);
ALTER TABLE "SentinelApproval" ADD COLUMN "attemptCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "SentinelApproval" ADD COLUMN "executedAt" TIMESTAMP(3);
ALTER TABLE "SentinelApproval" ADD COLUMN "failureReason" TEXT;

-- CreateTable
CREATE TABLE "SentinelExecutionLedger" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "approvalId" TEXT NOT NULL,
    "argumentsHmac" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "leaseId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SentinelExecutionLedger_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SentinelApproval_runId_turnId_argumentsHmac_key" ON "SentinelApproval"("runId" ASC, "turnId" ASC, "argumentsHmac" ASC);

-- CreateIndex
CREATE INDEX "SentinelApproval_ownerId_status_idx" ON "SentinelApproval"("ownerId" ASC, "status" ASC);

-- CreateIndex
CREATE INDEX "SentinelApproval_status_expiresAt_idx" ON "SentinelApproval"("status" ASC, "expiresAt" ASC);

-- CreateIndex
CREATE UNIQUE INDEX "SentinelExecutionLedger_approvalId_key" ON "SentinelExecutionLedger"("approvalId" ASC);

-- CreateIndex
CREATE UNIQUE INDEX "SentinelExecutionLedger_runId_argumentsHmac_key" ON "SentinelExecutionLedger"("runId" ASC, "argumentsHmac" ASC);

-- CreateIndex
CREATE INDEX "SentinelExecutionLedger_runId_createdAt_idx" ON "SentinelExecutionLedger"("runId" ASC, "createdAt" ASC);

-- AddForeignKey
ALTER TABLE "SentinelExecutionLedger" ADD CONSTRAINT "SentinelExecutionLedger_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SimulationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SentinelExecutionLedger" ADD CONSTRAINT "SentinelExecutionLedger_approvalId_fkey" FOREIGN KEY ("approvalId") REFERENCES "SentinelApproval"("id") ON DELETE CASCADE ON UPDATE CASCADE;
