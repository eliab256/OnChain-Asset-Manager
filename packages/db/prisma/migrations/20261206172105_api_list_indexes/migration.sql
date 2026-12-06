-- DropIndex
DROP INDEX "IndexActionLog_chainId_caller_idx";

-- DropIndex
DROP INDEX "ShareTransfer_chainId_from_idx";

-- DropIndex
DROP INDEX "ShareTransfer_chainId_to_idx";

-- CreateIndex
CREATE INDEX "IndexActionLog_chainId_caller_timestamp_idx" ON "IndexActionLog"("chainId", "caller", "timestamp");

-- CreateIndex
CREATE INDEX "IndexActionLog_chainId_timestamp_idx" ON "IndexActionLog"("chainId", "timestamp");

-- CreateIndex
CREATE INDEX "Position_chainId_indexAddress_balance_idx" ON "Position"("chainId", "indexAddress", "balance");

-- CreateIndex
CREATE INDEX "ShareTransfer_chainId_from_timestamp_idx" ON "ShareTransfer"("chainId", "from", "timestamp");

-- CreateIndex
CREATE INDEX "ShareTransfer_chainId_to_timestamp_idx" ON "ShareTransfer"("chainId", "to", "timestamp");
