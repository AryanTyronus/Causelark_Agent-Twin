-- Forward-only and purely additive: two new tables for the native SENTINEL
-- runtime-security subsystem, no change to any existing table, no backfill.
--
-- Runtime security risk and simulation/environment risk are separate concepts,
-- so these records live beside — not inside — the existing SimulationAction /
-- SimulationEvent tables. Both cascade from their run: a deleted run takes its
-- security audit trail with it, exactly like its actions and events.
--
-- SentinelDecisionEvent: one row per policy decision (ALLOW / BLOCK /
-- ESCALATE), including replay and fail-closed blocks, so the run's security
-- audit trail is complete without reconstruction.
--
-- SentinelApproval: one row per ESCALATE held for human review plus the
-- decision that human made. approverId is the Causelark session user id —
-- never a client-supplied identity. The signature column binds the approval to
-- the exact tool + arguments tuple, which is what lets the tool boundary reject
-- replayed or altered approvals.

-- CreateTable
CREATE TABLE "SentinelDecisionEvent" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "callId" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "decision" TEXT NOT NULL,
    "riskScore" INTEGER NOT NULL,
    "riskLevel" TEXT NOT NULL,
    "reasons" JSONB NOT NULL,
    "evidence" JSONB NOT NULL,
    "requiredApproval" BOOLEAN NOT NULL DEFAULT false,
    "policyVersion" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SentinelDecisionEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SentinelApproval" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "arguments" JSONB NOT NULL,
    "signature" TEXT NOT NULL,
    "riskScore" INTEGER NOT NULL,
    "riskLevel" TEXT NOT NULL,
    "reasons" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "approverId" TEXT,
    "approverEmail" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SentinelApproval_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SentinelDecisionEvent_runId_sequence_idx" ON "SentinelDecisionEvent"("runId" ASC, "sequence" ASC);

-- CreateIndex
CREATE INDEX "SentinelDecisionEvent_runId_createdAt_idx" ON "SentinelDecisionEvent"("runId" ASC, "createdAt" ASC);

-- CreateIndex
CREATE INDEX "SentinelApproval_runId_status_idx" ON "SentinelApproval"("runId" ASC, "status" ASC);

-- CreateIndex
CREATE INDEX "SentinelApproval_runId_createdAt_idx" ON "SentinelApproval"("runId" ASC, "createdAt" ASC);

-- AddForeignKey
ALTER TABLE "SentinelDecisionEvent" ADD CONSTRAINT "SentinelDecisionEvent_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SimulationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SentinelApproval" ADD CONSTRAINT "SentinelApproval_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SimulationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
