// src/routes/accessCodes.ts
// Gate verification for community security/admin staff (dashboard Gate
// Verify page), at /api/v1/access-codes:
//
// - POST /verify   { code } → who the artisan is and which booking it's for
//
// A community request gets a 6-character code when the artisan marks
// arrival (PATCH /service-requests/:id/arrive), valid for
// ACCESS_CODE_EXPIRY_HOURS. Staff only ever see codes for their OWN
// community. The first successful check is recorded (accessCodeUsedAt);
// later checks still pass but say when it was first used.

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { prisma } from '../server';
import { ok, fail } from '../utils/helpers';
import { publicProfile } from '../services/authService';
import { requireCommunityStaff } from '../middleware/auth';

const verifySchema = z.object({
  code: z.string().trim().toUpperCase().length(6, 'Access codes are 6 characters.'),
});

// The job is still on: the artisan is (or was just) on site.
const LIVE_STATUSES = ['ARTISAN_ARRIVED', 'ARTISAN_COMPLETED'] as const;
const ENDED_LABEL: Record<string, string> = {
  COMPLETED: 'completed', USER_COMPLETED: 'completed',
  USER_CANCELLED: 'cancelled', ARTISAN_CANCELLED: 'cancelled',
  ARTISAN_REJECTED: 'declined', EXPIRED: 'expired',
};

const accessCodeRoutes: FastifyPluginAsync = async (app) => {

  app.post('/verify', { preHandler: requireCommunityStaff }, async (req, reply) => {
    const parsed = verifySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send(fail('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Invalid code.'));
    }
    const { code } = parsed.data;

    // Re-checked on every call: a deactivated account (or community) stops
    // working at once, not when its token runs out. UNAUTHORIZED makes the
    // dashboard end the session.
    const staff = await prisma.communityAdmin.findFirst({
      where: { id: req.authUser.id, isActive: true, community: { isActive: true } },
      include: { community: { select: { id: true, name: true } } },
    });
    if (!staff) return reply.status(401).send(fail('UNAUTHORIZED', 'This account is no longer active.'));

    const sr = await prisma.serviceRequest.findFirst({
      where: { accessCode: code, communityId: staff.communityId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      include: {
        category: { select: { id: true, name: true } },
        artisan: { include: { category: { select: { id: true, name: true } } } },
        user: { select: { firstName: true, lastName: true } },
      },
    });
    if (!sr) {
      return reply.status(404).send(fail('INVALID_CODE', `No booking in ${staff.community.name} has this code. Check it with the artisan.`));
    }
    if (!(LIVE_STATUSES as readonly string[]).includes(sr.status)) {
      return reply.status(410).send(fail('CODE_ENDED', `This code is for a job that has been ${ENDED_LABEL[sr.status] ?? 'closed'}. Don't let the artisan in on it.`));
    }
    const now = new Date();
    if (sr.accessCodeExpiresAt && sr.accessCodeExpiresAt < now) {
      return reply.status(410).send(fail('CODE_EXPIRED', `This code expired at ${sr.accessCodeExpiresAt.toLocaleString('en-NG', { timeZone: 'Africa/Lagos' })}.`));
    }

    // Record the first entry only, and tell later checks when that was.
    const previouslyUsedAt = sr.accessCodeUsedAt;
    if (!previouslyUsedAt) {
      await prisma.serviceRequest.updateMany({ where: { id: sr.id, accessCodeUsedAt: null }, data: { accessCodeUsedAt: now } });
    }

    return reply.send(ok({
      artisan: sr.artisan ? publicProfile(sr.artisan) : null,
      user: sr.user,
      request: {
        id: sr.id,
        status: sr.status,
        category: sr.category,
        requestAddress: sr.requestAddress,
        createdAt: sr.createdAt,
        arrivedAt: sr.arrivedAt,
      },
      community: staff.community,
      accessCodeExpiresAt: sr.accessCodeExpiresAt,
      accessCodeUsedAt: previouslyUsedAt,
      verifiedAt: now,
    }));
  });

};

export default accessCodeRoutes;
