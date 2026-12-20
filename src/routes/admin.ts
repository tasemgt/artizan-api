// src/routes/admin.ts
// Super-admin dashboard endpoints (all requireAdmin). Auth login lives in
// auth.admin.ts. The basic user/artisan lists and category CRUD live in
// users.ts, artisans.ts and categories.ts; everything here is admin-only:
//
// - GET  /analytics/overview          dashboard tiles + recent requests
// - GET  /service-requests            list (search, status group, held fees)
// - GET  /service-requests/:id        full detail incl. fees, settlements, chat
// - POST /service-requests/:id/settle-fee   release/charge/refund either fee, any request status
// - PATCH /service-requests/:id/status      set the request's status by hand (logged, with a note)
// - GET  /wallets, /wallets/summary, /transactions
// - GET  /users/:id, /artisans/:id    one person: wallet, requests, stats
// - PATCH /users/:id/suspension, /artisans/:id/suspension
// - GET/PATCH /settings               platform settings (fee, search radius)

import { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { Prisma, RequestStatus, FeeStatus } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../server';
import { ok, fail, parsePagination, paginationMeta, generateAccessCode } from '../utils/helpers';
import { isArtisanBusy } from '../services/artisanBusy';
import { sanitiseUser } from '../services/authService';
import { requireAdmin } from '../middleware/auth';
import { captureHeldFee, releaseHeldFee } from '../services/artisanFee';
import { signChatImageUrls } from '../services/supabaseStorage';
import { markSuspended } from '../services/suspension';
import { SETTING_DEFS, SettingKey, listSettings, saveSettings } from '../services/platformSettings';

// ── Status groups ─────────────────────────────────────────────────────
const ACTIVE_STATUSES: RequestStatus[] = [
  'PENDING', 'ARTISAN_ACCEPTED', 'ARTISAN_ARRIVED', 'ARTISAN_COMPLETED', 'USER_COMPLETED',
];
const CANCELLED_STATUSES: RequestStatus[] = ['USER_CANCELLED', 'ARTISAN_CANCELLED', 'ARTISAN_REJECTED'];
// A hold on a request in one of these is stuck: nothing will capture or
// release it automatically (see services/artisanFee.ts).
const SETTLEABLE_STATUSES: RequestStatus[] = [...CANCELLED_STATUSES, 'EXPIRED'];

const STATUS_GROUPS: Record<string, RequestStatus[]> = {
  active: ACTIVE_STATUSES,
  completed: ['COMPLETED'],
  cancelled: CANCELLED_STATUSES,
  expired: ['EXPIRED'],
};

// Requests with a fee still held after the request ended: the dispute queue.
const heldFeeWhere: Prisma.ServiceRequestWhereInput = {
  status: { in: SETTLEABLE_STATUSES },
  OR: [{ feeStatus: 'HELD' }, { artisanFeeStatus: 'HELD' }],
};

const num = (d: Prisma.Decimal | number | null | undefined) => (d == null ? null : Number(d));

// Lagos is UTC+1 all year (no daylight saving).
function startOfLagosDay(now = new Date()): Date {
  const offsetMs = 60 * 60 * 1000;
  const day = 24 * 60 * 60 * 1000;
  return new Date(Math.floor((now.getTime() + offsetMs) / day) * day - offsetMs);
}
const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

const personSelect = {
  id: true, firstName: true, lastName: true, email: true, phoneNumber: true,
  profileImageUrl: true, isActive: true,
} as const;

const listInclude = {
  user: { select: personSelect },
  artisan: { select: personSelect },
  category: { select: { id: true, name: true } },
  community: { select: { id: true, name: true } },
} as const;

function serializeRequestRow(sr: any) {
  return {
    id: sr.id,
    status: sr.status,
    requestType: sr.requestType,
    requestAddress: sr.requestAddress,
    createdAt: sr.createdAt,
    completedAt: sr.completedAt,
    user: sr.user,
    artisan: sr.artisan,
    category: sr.category,
    community: sr.community ?? null,
    platformFeeUser: num(sr.platformFeeUser),
    feeStatus: sr.feeStatus,
    platformFeeArtisan: num(sr.platformFeeArtisan),
    artisanFeeStatus: sr.artisanFeeStatus,
    cancelledBy: sr.cancelledBy,
  };
}

function serializeTx(tx: any) {
  const owner = tx.wallet?.userOwner ?? tx.wallet?.artisanOwner ?? null;
  return {
    id: tx.id,
    type: tx.type,
    status: tx.status,
    amount: Number(tx.amount),
    balanceBefore: Number(tx.balanceBefore),
    balanceAfter: Number(tx.balanceAfter),
    referenceId: tx.referenceId,
    serviceRequestId: tx.serviceRequestId,
    metadata: tx.metadata,
    createdAt: tx.createdAt,
    ...(tx.wallet ? {
      ownerType: tx.wallet.ownerType,
      owner: owner ? { id: owner.id, firstName: owner.firstName, lastName: owner.lastName, email: owner.email } : null,
    } : {}),
    ...(tx.serviceRequest !== undefined ? { category: tx.serviceRequest?.category?.name ?? null } : {}),
  };
}

const ownerSelect = { select: { id: true, firstName: true, lastName: true, email: true } } as const;

function personSearch(search: string) {
  return [
    { firstName: { contains: search, mode: 'insensitive' as const } },
    { lastName:  { contains: search, mode: 'insensitive' as const } },
    { email:     { contains: search, mode: 'insensitive' as const } },
  ];
}

async function adminName(req: FastifyRequest): Promise<string> {
  const admin = await prisma.adminUser.findUnique({ where: { id: req.authUser.id }, select: { name: true, email: true } });
  return admin?.name || admin?.email || 'Admin';
}

// What an admin can do to one fee, by its current status, whatever stage
// the request is at (dispute resolution):
//   HELD      → RELEASE (give the hold back) or CAPTURE (charge the hold)
//   DEDUCTED  → REFUND (credit the charged amount back to the wallet)
//   otherwise → CHARGE (take it straight from the available balance)
// The request lifecycle never touches a fee once it has left PENDING/HELD,
// so an admin decision isn't undone by a later arrive/accept/confirm.
type FeeAction = 'RELEASE' | 'CAPTURE' | 'REFUND' | 'CHARGE';
const CHARGEABLE_FEE_STATUSES: FeeStatus[] = ['PENDING', 'FAILED', 'RELEASED', 'REFUNDED', 'WAIVED'];

function feeActionsFor(status: FeeStatus, amount: number | null, hasOwner: boolean): FeeAction[] {
  if (amount == null || amount <= 0 || !hasOwner) return [];
  if (status === 'HELD') return ['RELEASE', 'CAPTURE'];
  if (status === 'DEDUCTED') return ['REFUND'];
  return ['CHARGE'];
}

const settleSchema = z.object({
  party:  z.enum(['USER', 'ARTISAN']),
  action: z.enum(['RELEASE', 'CAPTURE', 'REFUND', 'CHARGE']),
  note:   z.string().trim().min(3, 'Add a short note (at least 3 characters).').max(500),
});

const suspensionSchema = z.object({
  suspended: z.boolean(),
  reason:    z.string().trim().max(500).optional(),
}).refine((v) => !v.suspended || (v.reason && v.reason.length >= 3), {
  message: 'Give a reason (at least 3 characters).', path: ['reason'],
});

// Statuses an admin can set by hand. USER_COMPLETED is never used by the
// request flow, so it isn't offered.
const ADMIN_SETTABLE_STATUSES: RequestStatus[] = [
  'PENDING', 'ARTISAN_ACCEPTED', 'ARTISAN_ARRIVED', 'ARTISAN_COMPLETED', 'COMPLETED',
  'USER_CANCELLED', 'ARTISAN_CANCELLED', 'ARTISAN_REJECTED', 'EXPIRED',
];
const STAGE: Partial<Record<RequestStatus, number>> = {
  PENDING: 0, ARTISAN_ACCEPTED: 1, ARTISAN_ARRIVED: 2, ARTISAN_COMPLETED: 3, COMPLETED: 4,
};
const STATUS_LABEL: Record<RequestStatus, string> = {
  PENDING: 'Waiting for the artisan', ARTISAN_ACCEPTED: 'Accepted, artisan on the way',
  ARTISAN_ARRIVED: 'Artisan arrived, work in progress', ARTISAN_COMPLETED: 'Artisan finished, awaiting confirmation',
  USER_COMPLETED: 'Confirmed by user', COMPLETED: 'Completed',
  USER_CANCELLED: 'Cancelled (user side)', ARTISAN_CANCELLED: 'Cancelled (artisan side)',
  ARTISAN_REJECTED: 'Declined', EXPIRED: 'Expired',
};

const statusSchema = z.object({
  status: z.enum(ADMIN_SETTABLE_STATUSES as [RequestStatus, ...RequestStatus[]]),
  note:   z.string().trim().min(3, 'Add a short note (at least 3 characters).').max(500),
});

const ACTION_PAST: Record<FeeAction, string> = {
  RELEASE: 'released', CAPTURE: 'charged', REFUND: 'refunded', CHARGE: 'charged',
};

class RouteError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

const adminRoutes: FastifyPluginAsync = async (app) => {

  app.get('/', async (_req, reply) => reply.send(ok(null)));

  // ── GET /analytics/overview — dashboard tiles + recent requests ──────
  app.get('/analytics/overview', { preHandler: requireAdmin }, async (_req, reply) => {
    const today = startOfLagosDay();
    const weekAgo = daysAgo(7);
    const [
      totalUsers, totalArtisans, pendingVerifications, onlineArtisans,
      activeRequests, completedToday, completedThisWeek, openDisputes,
      userFeesAll, artisanFeesAll, userFeesWeek, artisanFeesWeek, held, recent,
    ] = await Promise.all([
      prisma.user.count({ where: { deletedAt: null } }),
      prisma.artisan.count({ where: { deletedAt: null } }),
      prisma.artisan.count({ where: { verificationStatus: 'PENDING', deletedAt: null } }),
      prisma.artisan.count({ where: { isAvailable: true, isActive: true } }),
      prisma.serviceRequest.count({ where: { status: { in: ACTIVE_STATUSES } } }),
      prisma.serviceRequest.count({ where: { status: 'COMPLETED', completedAt: { gte: today } } }),
      prisma.serviceRequest.count({ where: { status: 'COMPLETED', completedAt: { gte: weekAgo } } }),
      prisma.serviceRequest.count({ where: heldFeeWhere }),
      prisma.serviceRequest.aggregate({ _sum: { platformFeeUser: true }, where: { feeStatus: 'DEDUCTED' } }),
      prisma.serviceRequest.aggregate({ _sum: { platformFeeArtisan: true }, where: { artisanFeeStatus: 'DEDUCTED' } }),
      prisma.serviceRequest.aggregate({ _sum: { platformFeeUser: true }, where: { feeStatus: 'DEDUCTED', feeDeductedAt: { gte: weekAgo } } }),
      prisma.serviceRequest.aggregate({ _sum: { platformFeeArtisan: true }, where: { artisanFeeStatus: 'DEDUCTED', artisanFeeDeductedAt: { gte: weekAgo } } }),
      prisma.wallet.aggregate({ _sum: { lockedAmount: true } }),
      prisma.serviceRequest.findMany({ orderBy: { createdAt: 'desc' }, take: 8, include: listInclude }),
    ]);

    return reply.send(ok({
      totalUsers, totalArtisans, pendingVerifications, onlineArtisans,
      activeRequests, completedToday, completedThisWeek, openDisputes,
      feesEarnedTotal: (num(userFeesAll._sum.platformFeeUser) ?? 0) + (num(artisanFeesAll._sum.platformFeeArtisan) ?? 0),
      feesEarnedThisWeek: (num(userFeesWeek._sum.platformFeeUser) ?? 0) + (num(artisanFeesWeek._sum.platformFeeArtisan) ?? 0),
      heldNow: num(held._sum.lockedAmount) ?? 0,
      recentRequests: recent.map(serializeRequestRow),
    }));
  });

  // ── GET /service-requests — list ─────────────────────────────────────
  // ?status=active|completed|cancelled|expired or one exact RequestStatus,
  // ?heldFees=1 for the dispute queue, ?search= (people, category, or an id),
  // ?userId= / ?artisanId= for one person's requests.
  app.get('/service-requests', { preHandler: requireAdmin }, async (req, reply) => {
    const { page, limit, skip } = parsePagination(req.query);
    const q = req.query as { status?: string; heldFees?: string; search?: string; userId?: string; artisanId?: string };
    const search = q.search?.trim();

    const and: Prisma.ServiceRequestWhereInput[] = [{ deletedAt: null }];
    if (q.status) {
      const group = STATUS_GROUPS[q.status];
      if (group) and.push({ status: { in: group } });
      else if ((Object.values(RequestStatus) as string[]).includes(q.status)) and.push({ status: q.status as RequestStatus });
    }
    if (q.heldFees === '1') and.push(heldFeeWhere);
    if (q.userId) and.push({ userId: q.userId });
    if (q.artisanId) and.push({ artisanId: q.artisanId });
    if (search) {
      const isUuid = /^[0-9a-f-]{36}$/i.test(search);
      and.push({
        OR: [
          ...(isUuid ? [{ id: search }] : []),
          { user: { OR: personSearch(search) } },
          { artisan: { is: { OR: personSearch(search) } } },
          { category: { name: { contains: search, mode: 'insensitive' as const } } },
        ],
      });
    }
    const where = { AND: and };

    const [rows, total] = await Promise.all([
      prisma.serviceRequest.findMany({ where, skip, take: limit, orderBy: { createdAt: 'desc' }, include: listInclude }),
      prisma.serviceRequest.count({ where }),
    ]);
    return reply.send(ok(rows.map(serializeRequestRow), paginationMeta(total, page, limit)));
  });

  // ── GET /service-requests/:id — everything about one request ─────────
  app.get<{ Params: { id: string } }>('/service-requests/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const sr = await prisma.serviceRequest.findUnique({
      where: { id: req.params.id },
      include: {
        ...listInclude,
        rating: true,
        feeSettlements: { orderBy: { createdAt: 'asc' } },
        statusChanges: { orderBy: { createdAt: 'asc' } },
        walletTransactions: { orderBy: { createdAt: 'asc' }, include: { wallet: { include: { userOwner: ownerSelect, artisanOwner: ownerSelect } } } },
        conversation: { include: { messages: { orderBy: { createdAt: 'asc' }, take: 500 } } },
      },
    });
    if (!sr) return reply.status(404).send(fail('NOT_FOUND', 'Request not found.'));

    const messages = sr.conversation?.messages ?? [];
    const urls = await signChatImageUrls(messages.filter((m) => m.imagePath).map((m) => m.imagePath!));

    return reply.send(ok({
      ...serializeRequestRow(sr),
      communityNameFreeText: sr.communityNameFreeText,
      cancellationReason: sr.cancellationReason,
      acceptedAt: sr.acceptedAt,
      arrivedAt: sr.arrivedAt,
      updatedAt: sr.updatedAt,
      feeHeldAt: sr.feeHeldAt,
      feeDeductedAt: sr.feeDeductedAt,
      artisanFeeHeldAt: sr.artisanFeeHeldAt,
      artisanFeeDeductedAt: sr.artisanFeeDeductedAt,
      // Kept for older dashboards: true where the old "ended with a held fee" rule applied.
      canSettle: SETTLEABLE_STATUSES.includes(sr.status),
      feeActions: {
        USER: feeActionsFor(sr.feeStatus, num(sr.platformFeeUser), true),
        ARTISAN: feeActionsFor(sr.artisanFeeStatus, num(sr.platformFeeArtisan), !!sr.artisanId),
      },
      rating: sr.rating ? { score: sr.rating.score, comment: sr.rating.comment, createdAt: sr.rating.createdAt } : null,
      settlements: sr.feeSettlements.map((s) => ({ ...s, amount: Number(s.amount) })),
      statusChanges: sr.statusChanges,
      settableStatuses: ADMIN_SETTABLE_STATUSES.filter((st) => st !== sr.status),
      transactions: sr.walletTransactions.map(serializeTx),
      conversation: sr.conversation ? {
        id: sr.conversation.id,
        messages: messages.map((m) => ({
          id: m.id,
          senderType: m.senderType,
          text: m.text,
          imageUrl: m.imagePath ? urls.get(m.imagePath) ?? null : null,
          createdAt: m.createdAt,
        })),
      } : null,
    }));
  });

  // ── POST /service-requests/:id/settle-fee — admin fee decision ───────
  // Works on the USER's or the ARTISAN's fee at any request status (see
  // feeActionsFor). Recorded as a FeeSettlement with the admin's note, on
  // the wallet transaction's metadata, and as a notification to the owner.
  app.post<{ Params: { id: string } }>('/service-requests/:id/settle-fee', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = settleSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send(fail('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Invalid input.', parsed.error.flatten().fieldErrors));
    }
    const { party, action, note } = parsed.data;
    const name = await adminName(req);

    try {
      const result = await prisma.$transaction(async (tx) => {
        const sr = await tx.serviceRequest.findUnique({ where: { id: req.params.id }, include: { category: true } });
        if (!sr) throw new RouteError(404, 'NOT_FOUND', 'Request not found.');
        const isUser = party === 'USER';
        const statusField = isUser ? 'feeStatus' : 'artisanFeeStatus';
        const deductedField = isUser ? 'feeDeductedAt' : 'artisanFeeDeductedAt';
        const current = isUser ? sr.feeStatus : sr.artisanFeeStatus;
        const amount = num(isUser ? sr.platformFeeUser : sr.platformFeeArtisan);
        const ownerId = isUser ? sr.userId : sr.artisanId;
        if (amount == null || amount <= 0 || !ownerId) throw new RouteError(409, 'NO_FEE', 'This request has no such fee.');
        if (!feeActionsFor(current, amount, true).includes(action)) {
          throw new RouteError(409, 'INVALID_FEE_ACTION', `This fee is ${current.toLowerCase()}; it can't be ${ACTION_PAST[action]} now. Reload to see its current state.`);
        }

        // Claim the fee in its current state, so two admins (or an admin and
        // the request lifecycle) can't act on it at the same time.
        const now = new Date();
        const newStatus: FeeStatus = action === 'RELEASE' ? 'RELEASED' : action === 'REFUND' ? 'REFUNDED' : 'DEDUCTED';
        const claimed = await tx.serviceRequest.updateMany({
          where: {
            id: sr.id,
            [statusField]: action === 'CHARGE' ? { in: CHARGEABLE_FEE_STATUSES } : action === 'REFUND' ? 'DEDUCTED' : 'HELD',
          },
          data: { [statusField]: newStatus, ...(newStatus === 'DEDUCTED' ? { [deductedField]: now } : {}) },
        });
        if (claimed.count === 0) throw new RouteError(409, 'FEE_CHANGED', 'This fee changed while you were looking at it. Reload and try again.');

        const owner = isUser
          ? await tx.user.findUniqueOrThrow({ where: { id: ownerId }, select: { walletId: true } })
          : await tx.artisan.findUniqueOrThrow({ where: { id: ownerId }, select: { walletId: true } });
        const walletId = owner.walletId;
        const metadata = { settledBy: name, adminId: req.authUser.id, note, settledAt: now.toISOString(), action };

        if (action === 'CAPTURE') await captureHeldFee(tx, walletId, sr.id, amount, metadata);
        else if (action === 'RELEASE') await releaseHeldFee(tx, walletId, sr.id, amount, metadata);
        else if (action === 'REFUND') {
          const wallet = await tx.wallet.update({ where: { id: walletId }, data: { balance: { increment: amount } } });
          await tx.walletTransaction.create({
            data: {
              walletId, type: 'REFUND', amount, status: 'SUCCESS', serviceRequestId: sr.id, metadata,
              balanceBefore: Number(wallet.balance) - amount, balanceAfter: wallet.balance,
            },
          });
        } else {
          // CHARGE: only from money that's actually available (not held).
          const charged = await tx.$executeRaw`
            UPDATE "wallets" SET "balance" = "balance" - ${amount}::numeric, "updatedAt" = now()
             WHERE "id" = ${walletId} AND "balance" - "lockedAmount" >= ${amount}::numeric`;
          if (charged === 0) {
            const w = await tx.wallet.findUniqueOrThrow({ where: { id: walletId } });
            const available = Number(w.balance) - Number(w.lockedAmount);
            throw new RouteError(409, 'INSUFFICIENT_FUNDS',
              `Their wallet only has ₦${available.toLocaleString('en-NG')} available, less than the ₦${amount.toLocaleString('en-NG')} fee.`);
          }
          const wallet = await tx.wallet.findUniqueOrThrow({ where: { id: walletId } });
          await tx.walletTransaction.create({
            data: {
              walletId, type: 'PLATFORM_FEE', amount, status: 'SUCCESS', serviceRequestId: sr.id, metadata,
              balanceBefore: Number(wallet.balance) + amount, balanceAfter: wallet.balance,
            },
          });
        }

        await tx.feeSettlement.create({
          data: { serviceRequestId: sr.id, party, action, amount, note, adminId: req.authUser.id, adminName: name },
        });

        const naira = `₦${amount.toLocaleString('en-NG')}`;
        const cat = sr.category.name;
        const message: Record<FeeAction, { title: string; body: string }> = {
          RELEASE: { title: `${naira} returned to your wallet`, body: `The ${naira} held for your ${cat} request has been released back to your wallet.` },
          CAPTURE: { title: `${naira} fee charged`, body: `After review, the ${naira} held for your ${cat} request has been charged.` },
          REFUND:  { title: `${naira} refunded`, body: `After review, the ${naira} fee charged for your ${cat} request has been refunded to your wallet.` },
          CHARGE:  { title: `${naira} fee charged`, body: `After review, a ${naira} fee for your ${cat} request has been charged to your wallet.` },
        };
        await tx.notification.create({
          data: {
            recipientId: ownerId,
            recipientType: party,
            ...message[action],
            data: { type: 'FEE_SETTLED', serviceRequestId: sr.id, action },
          },
        });
        return { id: sr.id, party, action, feeStatus: newStatus };
      });
      return reply.send(ok(result));
    } catch (e) {
      if (e instanceof RouteError) return reply.status(e.statusCode).send(fail(e.code, e.message));
      throw e;
    }
  });

  // ── PATCH /service-requests/:id/status — admin sets the status ──────
  // For dispute resolution and fixing stuck requests. Timestamps follow the
  // new stage: moving forward stamps a missing acceptedAt/arrivedAt/
  // completedAt, moving back to an active stage clears the later ones; a
  // cancelled/declined/expired status keeps them as history. Money is NOT
  // moved: fees stay as they are and are settled separately (settle-fee).
  // Both people get a notification; the change is logged with the note.
  app.patch<{ Params: { id: string } }>('/service-requests/:id/status', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send(fail('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Invalid input.', parsed.error.flatten().fieldErrors));
    }
    const { status: to, note } = parsed.data;
    const name = await adminName(req);

    try {
      const result = await prisma.$transaction(async (tx) => {
        const sr = await tx.serviceRequest.findUnique({ where: { id: req.params.id }, include: { category: true } });
        if (!sr || sr.deletedAt) throw new RouteError(404, 'NOT_FOUND', 'Request not found.');
        const from = sr.status;
        if (from === to) throw new RouteError(409, 'SAME_STATUS', 'The request already has that status.');
        if (to === 'ARTISAN_ACCEPTED' || to === 'ARTISAN_ARRIVED') {
          if (!sr.artisanId) throw new RouteError(409, 'NO_ARTISAN', 'This request has no artisan.');
          if (await isArtisanBusy(sr.artisanId, sr.id)) {
            throw new RouteError(409, 'ARTISAN_BUSY', 'The artisan is on another job right now. Finish or change that request first.');
          }
        }

        const now = new Date();
        const stage = STAGE[to];
        const data: Prisma.ServiceRequestUpdateInput = { status: to };
        if (stage !== undefined) {
          // Active or completed: stamp what's missing, clear what's beyond.
          if (stage >= 1 && !sr.acceptedAt) data.acceptedAt = now;
          if (stage >= 2 && !sr.arrivedAt) data.arrivedAt = now;
          if (stage === 4) data.completedAt = sr.completedAt ?? now;
          if (stage < 1) data.acceptedAt = null;
          if (stage < 2) data.arrivedAt = null;
          if (stage < 4) data.completedAt = null;
          data.cancelledBy = null;
          data.cancellationReason = null;
          if (to === 'ARTISAN_ARRIVED' && sr.requestType === 'COMMUNITY' && !sr.accessCode) {
            const hours = parseInt(process.env.ACCESS_CODE_EXPIRY_HOURS ?? '4', 10);
            data.accessCode = generateAccessCode();
            data.accessCodeExpiresAt = new Date(now.getTime() + hours * 60 * 60 * 1000);
          }
        } else {
          // Cancelled / declined / expired, by Artizan support.
          data.cancelledBy = 'ADMIN';
          data.cancellationReason = note;
        }

        // Conditional on the status we read, so two admins can't clash.
        const claimed = await tx.serviceRequest.updateMany({ where: { id: sr.id, status: from }, data: { status: to } });
        if (claimed.count === 0) throw new RouteError(409, 'STATUS_CHANGED', 'The request changed while you were looking at it. Reload and try again.');
        await tx.serviceRequest.update({ where: { id: sr.id }, data });

        await tx.requestStatusChange.create({
          data: { serviceRequestId: sr.id, fromStatus: from, toStatus: to, note, adminId: req.authUser.id, adminName: name },
        });

        const title = `${sr.category.name} request updated`;
        const body = `Artizan support changed this request to "${STATUS_LABEL[to]}". Note: ${note}`;
        const recipients: { id: string; type: 'USER' | 'ARTISAN' }[] = [
          { id: sr.userId, type: 'USER' },
          ...(sr.artisanId ? [{ id: sr.artisanId, type: 'ARTISAN' as const }] : []),
        ];
        await tx.notification.createMany({
          data: recipients.map((r) => ({
            recipientId: r.id, recipientType: r.type, title, body,
            data: { type: 'REQUEST_STATUS_CHANGED', serviceRequestId: sr.id, status: to },
          })),
        });
        return { id: sr.id, fromStatus: from, status: to };
      });
      return reply.send(ok(result));
    } catch (e) {
      if (e instanceof RouteError) return reply.status(e.statusCode).send(fail(e.code, e.message));
      throw e;
    }
  });

  // ── GET /wallets — every wallet with its owner ───────────────────────
  // ?ownerType=USER|ARTISAN, ?search= (owner), ?held=1 (only wallets with a hold)
  app.get('/wallets', { preHandler: requireAdmin }, async (req, reply) => {
    const { page, limit, skip } = parsePagination(req.query);
    const q = req.query as { ownerType?: string; search?: string; held?: string };
    const search = q.search?.trim();
    const and: Prisma.WalletWhereInput[] = [];
    if (q.ownerType === 'USER' || q.ownerType === 'ARTISAN') and.push({ ownerType: q.ownerType });
    if (q.held === '1') and.push({ lockedAmount: { gt: 0 } });
    if (search) {
      and.push({ OR: [
        { userOwner: { is: { OR: personSearch(search) } } },
        { artisanOwner: { is: { OR: personSearch(search) } } },
      ] });
    }
    const where = { AND: and };
    const [rows, total] = await Promise.all([
      prisma.wallet.findMany({
        where, skip, take: limit, orderBy: [{ balance: 'desc' }, { createdAt: 'desc' }],
        include: { userOwner: ownerSelect, artisanOwner: ownerSelect },
      }),
      prisma.wallet.count({ where }),
    ]);
    return reply.send(ok(rows.map((w) => ({
      id: w.id,
      ownerType: w.ownerType,
      owner: w.userOwner ?? w.artisanOwner ?? null,
      balance: Number(w.balance),
      lockedAmount: Number(w.lockedAmount),
      availableBalance: Number(w.balance) - Number(w.lockedAmount),
      updatedAt: w.updatedAt,
    })), paginationMeta(total, page, limit)));
  });

  // ── GET /wallets/summary — money totals for Wallets & Fees ───────────
  app.get('/wallets/summary', { preHandler: requireAdmin }, async (_req, reply) => {
    const monthAgo = daysAgo(30);
    const [byOwner, userFees, artisanFees, userFees30, artisanFees30, topUps, topUps30] = await Promise.all([
      prisma.wallet.groupBy({ by: ['ownerType'], _sum: { balance: true, lockedAmount: true } }),
      prisma.serviceRequest.aggregate({ _sum: { platformFeeUser: true }, where: { feeStatus: 'DEDUCTED' } }),
      prisma.serviceRequest.aggregate({ _sum: { platformFeeArtisan: true }, where: { artisanFeeStatus: 'DEDUCTED' } }),
      prisma.serviceRequest.aggregate({ _sum: { platformFeeUser: true }, where: { feeStatus: 'DEDUCTED', feeDeductedAt: { gte: monthAgo } } }),
      prisma.serviceRequest.aggregate({ _sum: { platformFeeArtisan: true }, where: { artisanFeeStatus: 'DEDUCTED', artisanFeeDeductedAt: { gte: monthAgo } } }),
      prisma.walletTransaction.aggregate({ _sum: { amount: true }, _count: true, where: { type: 'FUND', status: 'SUCCESS' } }),
      prisma.walletTransaction.aggregate({ _sum: { amount: true }, where: { type: 'FUND', status: 'SUCCESS', createdAt: { gte: monthAgo } } }),
    ]);
    const sumFor = (t: 'USER' | 'ARTISAN') => byOwner.find((g) => g.ownerType === t)?._sum;
    const balanceUsers = num(sumFor('USER')?.balance) ?? 0;
    const balanceArtisans = num(sumFor('ARTISAN')?.balance) ?? 0;
    return reply.send(ok({
      balanceUsers,
      balanceArtisans,
      balanceTotal: balanceUsers + balanceArtisans,
      heldNow: (num(sumFor('USER')?.lockedAmount) ?? 0) + (num(sumFor('ARTISAN')?.lockedAmount) ?? 0),
      feesEarnedTotal: (num(userFees._sum.platformFeeUser) ?? 0) + (num(artisanFees._sum.platformFeeArtisan) ?? 0),
      feesEarned30d: (num(userFees30._sum.platformFeeUser) ?? 0) + (num(artisanFees30._sum.platformFeeArtisan) ?? 0),
      topUpsTotal: num(topUps._sum.amount) ?? 0,
      topUpsCount: topUps._count,
      topUps30d: num(topUps30._sum.amount) ?? 0,
    }));
  });

  // ── GET /transactions — every wallet transaction ─────────────────────
  // ?type=FUND|PLATFORM_FEE|…, ?status=PENDING|SUCCESS|FAILED|RELEASED,
  // ?ownerType=, ?search= (owner), ?from=/?to= (YYYY-MM-DD, Lagos days),
  // ?walletOwnerId= for one person.
  app.get('/transactions', { preHandler: requireAdmin }, async (req, reply) => {
    const { page, limit, skip } = parsePagination(req.query);
    const q = req.query as { type?: string; status?: string; ownerType?: string; search?: string; from?: string; to?: string; walletOwnerId?: string };
    const search = q.search?.trim();
    const and: Prisma.WalletTransactionWhereInput[] = [];
    if (q.type) and.push({ type: q.type as any });
    if (q.status) and.push({ status: q.status as any });
    if (q.ownerType === 'USER' || q.ownerType === 'ARTISAN') and.push({ wallet: { ownerType: q.ownerType } });
    // Wallet.ownerId is a random id set at signup, not the person's id, so
    // go through the owner relation.
    if (q.walletOwnerId) {
      and.push({ wallet: { OR: [
        { userOwner: { is: { id: q.walletOwnerId } } },
        { artisanOwner: { is: { id: q.walletOwnerId } } },
      ] } });
    }
    const lagosDate = (s: string, endOfDay: boolean) => {
      const d = new Date(`${s}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+01:00`);
      return Number.isNaN(d.getTime()) ? null : d;
    };
    const from = q.from ? lagosDate(q.from, false) : null;
    const to = q.to ? lagosDate(q.to, true) : null;
    if (from || to) and.push({ createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } });
    if (search) {
      and.push({ wallet: { OR: [
        { userOwner: { is: { OR: personSearch(search) } } },
        { artisanOwner: { is: { OR: personSearch(search) } } },
      ] } });
    }
    const where = { AND: and };
    const [rows, total] = await Promise.all([
      prisma.walletTransaction.findMany({
        where, skip, take: limit, orderBy: { createdAt: 'desc' },
        include: {
          wallet: { include: { userOwner: ownerSelect, artisanOwner: ownerSelect } },
          serviceRequest: { select: { category: { select: { name: true } } } },
        },
      }),
      prisma.walletTransaction.count({ where }),
    ]);
    return reply.send(ok(rows.map(serializeTx), paginationMeta(total, page, limit)));
  });

  // ── GET /users/:id, /artisans/:id — one person, everything about them ─
  async function personDetail(kind: 'user' | 'artisan', id: string) {
    const person = kind === 'user'
      ? await prisma.user.findUnique({ where: { id }, include: { wallet: true } })
      : await prisma.artisan.findUnique({ where: { id }, include: { wallet: true, category: true } });
    if (!person) return null;

    const reqWhere = kind === 'user' ? { userId: id } : { artisanId: id };
    const [byStatus, recentRequests, transactions, ratingAgg, documents] = await Promise.all([
      prisma.serviceRequest.groupBy({ by: ['status'], _count: true, where: reqWhere }),
      prisma.serviceRequest.findMany({ where: reqWhere, orderBy: { createdAt: 'desc' }, take: 10, include: listInclude }),
      prisma.walletTransaction.findMany({
        where: { walletId: person.walletId }, orderBy: { createdAt: 'desc' }, take: 10,
        include: { serviceRequest: { select: { category: { select: { name: true } } } } },
      }),
      kind === 'artisan'
        ? prisma.rating.aggregate({ _avg: { score: true }, _count: true, where: { artisanId: id } })
        : Promise.resolve(null),
      kind === 'artisan'
        ? prisma.artisanDocument.findMany({ where: { artisanId: id }, orderBy: { createdAt: 'asc' } })
        : Promise.resolve(null),
    ]);
    const count = (statuses: RequestStatus[]) =>
      byStatus.filter((g) => statuses.includes(g.status)).reduce((n, g) => n + g._count, 0);
    const { wallet, ...rest } = person as any;

    return {
      ...sanitiseUser(rest),
      wallet: wallet ? {
        id: wallet.id,
        balance: Number(wallet.balance),
        lockedAmount: Number(wallet.lockedAmount),
        availableBalance: Number(wallet.balance) - Number(wallet.lockedAmount),
      } : null,
      stats: {
        total: byStatus.reduce((n, g) => n + g._count, 0),
        active: count(ACTIVE_STATUSES),
        completed: count(['COMPLETED']),
        cancelled: count(CANCELLED_STATUSES),
        expired: count(['EXPIRED']),
        ...(ratingAgg ? { averageRating: ratingAgg._avg.score, ratingCount: ratingAgg._count } : {}),
      },
      recentRequests: recentRequests.map(serializeRequestRow),
      transactions: transactions.map(serializeTx),
      ...(documents ? { documents } : {}),
    };
  }

  app.get<{ Params: { id: string } }>('/users/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const detail = await personDetail('user', req.params.id);
    if (!detail) return reply.status(404).send(fail('NOT_FOUND', 'User not found.'));
    return reply.send(ok(detail));
  });

  app.get<{ Params: { id: string } }>('/artisans/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const detail = await personDetail('artisan', req.params.id);
    if (!detail) return reply.status(404).send(fail('NOT_FOUND', 'Artisan not found.'));
    return reply.send(ok(detail));
  });

  // ── PATCH /users/:id/suspension, /artisans/:id/suspension ────────────
  // Suspending blocks login, token refresh and every authenticated call at
  // once (services/suspension.ts); a suspended artisan is also taken offline
  // and hidden from matching. Requests already in progress are left as they
  // are — review them from Service Requests.
  async function setSuspension(kind: 'user' | 'artisan', req: FastifyRequest<{ Params: { id: string } }>, reply: any) {
    const parsed = suspensionSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send(fail('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Invalid input.'));
    }
    const { suspended, reason } = parsed.data;
    const data = suspended
      ? { isActive: false, suspendedAt: new Date(), suspensionReason: reason ?? null }
      : { isActive: true, suspendedAt: null, suspensionReason: null };
    try {
      const updated = kind === 'user'
        ? await prisma.user.update({ where: { id: req.params.id }, data })
        : await prisma.artisan.update({ where: { id: req.params.id }, data: { ...data, ...(suspended ? { isAvailable: false } : {}) } });
      markSuspended(updated.id, suspended);
      return reply.send(ok(sanitiseUser(updated)));
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
        return reply.status(404).send(fail('NOT_FOUND', `${kind === 'user' ? 'User' : 'Artisan'} not found.`));
      }
      throw e;
    }
  }
  app.patch<{ Params: { id: string } }>('/users/:id/suspension', { preHandler: requireAdmin }, (req, reply) => setSuspension('user', req, reply));
  app.patch<{ Params: { id: string } }>('/artisans/:id/suspension', { preHandler: requireAdmin }, (req, reply) => setSuspension('artisan', req, reply));

  // ── GET/PATCH /settings — platform settings ──────────────────────────
  app.get('/settings', { preHandler: requireAdmin }, async (_req, reply) => {
    return reply.send(ok(listSettings().map((s) => ({ ...s, min: SETTING_DEFS[s.key].min, max: SETTING_DEFS[s.key].max, default: SETTING_DEFS[s.key].default }))));
  });

  app.patch('/settings', { preHandler: requireAdmin }, async (req, reply) => {
    const shape = Object.fromEntries(
      (Object.keys(SETTING_DEFS) as SettingKey[]).map((k) => [k, z.number().min(SETTING_DEFS[k].min).max(SETTING_DEFS[k].max).optional()]),
    );
    const parsed = z.object(shape).strict().safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return reply.status(400).send(fail('VALIDATION_ERROR', issue ? `${issue.path.join('.') || 'settings'}: ${issue.message}` : 'Invalid input.'));
    }
    const values = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined)) as Partial<Record<SettingKey, number>>;
    if (Object.keys(values).length === 0) return reply.status(400).send(fail('VALIDATION_ERROR', 'Nothing to update.'));
    await saveSettings(values, req.authUser.id);
    return reply.send(ok(listSettings()));
  });
};

export default adminRoutes;
