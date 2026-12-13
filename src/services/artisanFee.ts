// src/services/artisanFee.ts
// The ARTISAN's per-request fee (₦500 by default). Separate from the user's
// platform fee (Category.platformFeeNgn, held on /arrive) — see the
// artisanFee* columns on ServiceRequest.
//
// Lifecycle (product decisions, 2026-12-12):
// - An artisan needs at least this much AVAILABLE (balance - lockedAmount)
//   to be shown in /artisans/nearby, to be requested, and to accept.
// - Held (escrowed in Wallet.lockedAmount) on PATCH /:id/accept.
// - Captured on the user's PATCH /:id/confirm.
// - Released immediately if the USER cancels after the artisan accepted
//   (ARTISAN_ACCEPTED / ARTISAN_ARRIVED).
// - Left HELD, pending admin review, if the artisan cancels, or if the user
//   rejects the artisan's completion claim (cancel from ARTISAN_COMPLETED)
//   — that's the dispute case. A super admin settles it from the dashboard
//   (POST /admin/service-requests/:id/settle-fee).

import { Prisma } from '@prisma/client';
import { getSetting } from './platformSettings';

type Tx = Prisma.TransactionClient;

// Changeable from the dashboard's Platform Settings (falls back to
// ARTISAN_REQUEST_FEE_NGN, then 500). Each request snapshots it in
// platformFeeArtisan, so a change never affects a request already made.
export function artisanRequestFeeNgn(): number {
  return getSetting('artisanRequestFeeNgn');
}

export function availableBalance(wallet: { balance: Prisma.Decimal | number; lockedAmount: Prisma.Decimal | number }): number {
  return Number(wallet.balance) - Number(wallet.lockedAmount);
}

/**
 * Escrows `fee` in the wallet iff it's available, in a single conditional
 * UPDATE so two concurrent accepts can't both pass a read-then-write check.
 * Returns false (and changes nothing) if funds are insufficient.
 */
export async function holdFee(tx: Tx, walletId: string, serviceRequestId: string, fee: number): Promise<boolean> {
  const updated = await tx.$executeRaw`
    UPDATE "wallets"
       SET "lockedAmount" = "lockedAmount" + ${fee}::numeric, "updatedAt" = now()
     WHERE "id" = ${walletId}
       AND "balance" - "lockedAmount" >= ${fee}::numeric`;
  if (updated === 0) return false;

  const wallet = await tx.wallet.findUniqueOrThrow({ where: { id: walletId } });
  // Raw balance is untouched by a hold — only lockedAmount moves. This
  // PENDING row becomes SUCCESS on capture or RELEASED on release.
  await tx.walletTransaction.create({
    data: {
      walletId,
      type: 'PLATFORM_FEE',
      amount: fee,
      balanceBefore: wallet.balance,
      balanceAfter: wallet.balance,
      status: 'PENDING',
      serviceRequestId,
    },
  });
  return true;
}

// The hold's own PENDING row. Scoped by walletId as well as request id: the
// user's fee hold and the artisan's fee hold share the same serviceRequestId.
async function findPendingHold(tx: Tx, walletId: string, serviceRequestId: string) {
  return tx.walletTransaction.findFirst({
    where: { walletId, serviceRequestId, type: 'PLATFORM_FEE', status: 'PENDING' },
  });
}

/** Releases the escrow and deducts it from balance, in one step. */
export async function captureHeldFee(tx: Tx, walletId: string, serviceRequestId: string, fee: number, metadata?: Prisma.InputJsonObject): Promise<void> {
  const wallet = await tx.wallet.findUniqueOrThrow({ where: { id: walletId } });
  await tx.wallet.update({
    where: { id: walletId },
    data: { balance: { decrement: fee }, lockedAmount: { decrement: fee } },
  });
  const pending = await findPendingHold(tx, walletId, serviceRequestId);
  if (pending) {
    await tx.walletTransaction.update({
      where: { id: pending.id },
      data: {
        status: 'SUCCESS',
        balanceBefore: wallet.balance,
        balanceAfter: Number(wallet.balance) - fee,
        ...(metadata ? { metadata } : {}),
      },
    });
  }
}

/** Gives a hold back without charging anything. */
export async function releaseHeldFee(tx: Tx, walletId: string, serviceRequestId: string, fee: number, metadata?: Prisma.InputJsonObject): Promise<void> {
  await tx.wallet.update({ where: { id: walletId }, data: { lockedAmount: { decrement: fee } } });
  const pending = await findPendingHold(tx, walletId, serviceRequestId);
  if (pending) {
    await tx.walletTransaction.update({
      where: { id: pending.id },
      data: { status: 'RELEASED', ...(metadata ? { metadata } : {}) },
    });
  }
}
