-- Artisan request fee (flat ARTISAN_REQUEST_FEE_NGN, ₦500 default): held from
-- the artisan's wallet on PATCH /service-requests/:id/accept, captured on the
-- user's /confirm, released if the USER cancels after acceptance, left held
-- (pending admin review, no release endpoint yet) if the artisan cancels or
-- the user rejects the completion claim. Tracked separately from the user's
-- feeStatus/feeHeldAt/feeDeductedAt.
ALTER TYPE "FeeStatus" ADD VALUE 'RELEASED';
ALTER TYPE "WalletTxStatus" ADD VALUE 'RELEASED';
ALTER TABLE "service_requests" ADD COLUMN "artisanFeeStatus" "FeeStatus" NOT NULL DEFAULT 'PENDING';
ALTER TABLE "service_requests" ADD COLUMN "artisanFeeHeldAt" TIMESTAMP(3);
ALTER TABLE "service_requests" ADD COLUMN "artisanFeeDeductedAt" TIMESTAMP(3);
