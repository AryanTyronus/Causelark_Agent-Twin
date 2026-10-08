-- Forward-only. Separates ACTION identity from AUTHORIZATION identity.
--
-- The bug this migration exists to close: `argumentsHmac` is an HMAC over
-- (runId, ownerId, turnId, toolName, arguments, bindingNonce), and `bindingNonce`
-- is fresh per row. Two approval rows describing the same action therefore never
-- share an `argumentsHmac`, so both of the uniqueness constraints that were
-- supposed to make execution at-most-once could never collide:
--
--   SentinelApproval        UNIQUE(runId, turnId, argumentsHmac)   -- never fired
--   SentinelExecutionLedger UNIQUE(runId, argumentsHmac)           -- never fired
--
-- A repeated escalation of one action in a turn produced two independently
-- redeemable approvals, and the ledger's durable replay guard could not stop the
-- second from executing.
--
-- What changes:
--
-- 1. Both tables gain `actionDigest`: a digest over the *nonce-free* action
--    identity (runId, turnId, toolName, canonical arguments). It says "this
--    exact action" — nothing else. It deliberately excludes bindingNonce,
--    approvalId, leaseId, timestamps and approver identity, and it is not keyed
--    on a rotatable secret, so the same action always digests to the same value.
--
-- 2. The uniqueness constraints move onto it:
--        UNIQUE(runId, turnId, actionDigest)   -- one approval per action per turn
--        UNIQUE(runId, actionDigest)           -- one execution per action per run
--
-- 3. `argumentsHmac` and `bindingNonce` are untouched. The binding stays exactly
--    what it was — the server-secret HMAC that proves an authorization row is
--    authentic and unaltered, with the per-row nonce preventing a binding from
--    being lifted onto another row. `actionDigest` does not replace it and is
--    not an authenticator; redemption still requires a verifying `argumentsHmac`.
--
-- Pre-existing rows. No code path in the previous revision could create one
-- while the deployment registers no side-effect tool and therefore never
-- escalates, so in practice this section is a no-op. If a development database
-- does carry rows, they are preserved rather than deleted: each is backfilled
-- with a digest derived from its own primary key, which is unique by
-- construction. That is what lets both NOT NULL columns and the unique indexes
-- be created without touching a single row — a digest computed from the action
-- fields instead would collide across the very duplicates this migration is
-- about, and resolving those collisions would mean deleting approval or
-- execution records. The trade-off is explicit: a legacy row keeps a distinct
-- identity, so it neither dedupes against another legacy row nor against a row
-- created after this migration. It is still fully bound, still owner-scoped and
-- still redeemable exactly once — it simply sits outside the new dedup identity,
-- which is the honest description of a row written before that identity existed.

-- AlterTable: added nullable, then backfilled, then constrained. A bare
-- `ADD COLUMN ... NOT NULL` fails on a non-empty table.
ALTER TABLE "SentinelApproval" ADD COLUMN "actionDigest" TEXT;

-- Backfill: unique per legacy row, so the unique index below can always be built.
UPDATE "SentinelApproval"
   SET "actionDigest" = encode(
           sha256(convert_to('sentinel-legacy-approval:' || "id", 'UTF8')),
           'hex'
       )
 WHERE "actionDigest" IS NULL;

ALTER TABLE "SentinelApproval" ALTER COLUMN "actionDigest" SET NOT NULL;

-- DropIndex / CreateIndex: the constraint moves from the nonce-bound HMAC to the
-- nonce-free action digest.
DROP INDEX IF EXISTS "SentinelApproval_runId_turnId_argumentsHmac_key";

CREATE UNIQUE INDEX "SentinelApproval_runId_turnId_actionDigest_key" ON "SentinelApproval"("runId", "turnId", "actionDigest");

-- AlterTable
ALTER TABLE "SentinelExecutionLedger" ADD COLUMN "actionDigest" TEXT;

-- Backfill from the approval the ledger entry was written for. A ledger row is
-- only ever created inside the claiming transaction, so its approval row always
-- exists (the foreign key below guarantees it).
UPDATE "SentinelExecutionLedger" AS l
   SET "actionDigest" = a."actionDigest"
  FROM "SentinelApproval" AS a
 WHERE l."approvalId" = a."id"
   AND l."actionDigest" IS NULL;

ALTER TABLE "SentinelExecutionLedger" ALTER COLUMN "actionDigest" SET NOT NULL;

-- DropIndex / CreateIndex
DROP INDEX IF EXISTS "SentinelExecutionLedger_runId_argumentsHmac_key";

CREATE UNIQUE INDEX "SentinelExecutionLedger_runId_actionDigest_key" ON "SentinelExecutionLedger"("runId", "actionDigest");
