-- IndexerError.kind: the type of the error, until now the first word of context ("reserveMismatch 0x… at 0x…:3").
-- Added nullable, filled from context for the rows already there, then NOT NULL. context keeps only the rest (where it
-- happened), as the indexer writes it from now on; a context that was only the kind becomes null.
ALTER TABLE "IndexerError" ADD COLUMN "kind" VARCHAR(64);

UPDATE "IndexerError"
SET "kind" = COALESCE(NULLIF(split_part("context", ' ', 1), ''), 'unknown'),
    "context" = NULLIF(btrim(substr("context", length(split_part("context", ' ', 1)) + 1)), '');

ALTER TABLE "IndexerError" ALTER COLUMN "kind" SET NOT NULL;

-- IndexerStatus: one row per chain, written by the metrics reporter of the indexer.
CREATE TABLE "IndexerStatus" (
    "chainId" INTEGER NOT NULL,
    "headBlockNumber" BIGINT NOT NULL,
    "headCheckedAt" TIMESTAMP(3) NOT NULL,
    "lagBlocks" BIGINT NOT NULL,
    "blocksPerSecond" DOUBLE PRECISION NOT NULL,
    "eventsPerSecond" DOUBLE PRECISION NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IndexerStatus_pkey" PRIMARY KEY ("chainId")
);

-- CreateIndex
CREATE INDEX "IndexerError_chainId_kind_id_idx" ON "IndexerError"("chainId", "kind", "id");
