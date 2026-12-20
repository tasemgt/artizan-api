// src/routes/artisanCommunities.ts
// The artisan's side of community Artisan Networks (app: Profile → My
// Communities), at /api/v1/artisans/me/communities. Artisans only.
//
// - GET    /              my memberships, any status, with the community
// - POST   /              { communityId } apply (joins at once if invited)
// - POST   /:id/accept    accept an invite
// - DELETE /:id           leave, withdraw an application, or decline an invite
// Browsing communities to apply to uses GET /communities.
// See services/communityNetwork.ts for the states.

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { prisma } from '../server';
import { ok, fail } from '../utils/helpers';
import { requireArtisan } from '../middleware/auth';

const communitySelect = { id: true, name: true, type: true, address: true, isActive: true } as const;

const artisanCommunityRoutes: FastifyPluginAsync = async (app) => {

  app.get('/', { preHandler: requireArtisan }, async (req, reply) => {
    const rows = await prisma.communityArtisan.findMany({
      where: { artisanId: req.authUser.id, community: { isActive: true } },
      include: { community: { select: communitySelect } },
      orderBy: { createdAt: 'desc' },
    });
    return reply.send(ok(rows.map((r) => ({
      id: r.id, status: r.status, initiatedBy: r.initiatedBy, createdAt: r.createdAt,
      approvedAt: r.approvedAt, rejectedAt: r.rejectedAt, community: r.community,
    }))));
  });

  app.post('/', { preHandler: requireArtisan }, async (req, reply) => {
    const parsed = z.object({ communityId: z.string().uuid() }).safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(fail('VALIDATION_ERROR', 'communityId is required.'));
    const artisan = await prisma.artisan.findUnique({ where: { id: req.authUser.id }, select: { verificationStatus: true } });
    if (artisan?.verificationStatus !== 'APPROVED') {
      return reply.status(403).send(fail('NOT_APPROVED', 'You can join community networks once your account is approved.'));
    }
    const community = await prisma.community.findFirst({ where: { id: parsed.data.communityId, isActive: true }, select: { id: true, name: true } });
    if (!community) return reply.status(404).send(fail('NOT_FOUND', 'Community not found.'));

    const key = { communityId_artisanId: { communityId: community.id, artisanId: req.authUser.id } };
    const existing = await prisma.communityArtisan.findUnique({ where: key });
    if (existing?.status === 'ACTIVE') return reply.status(409).send(fail('ALREADY_MEMBER', `You're already in ${community.name}'s network.`));
    if (existing?.status === 'PENDING_COMMUNITY_APPROVAL') return reply.status(409).send(fail('ALREADY_APPLIED', `You've already asked to join ${community.name}.`));

    // Invited already: applying is accepting.
    const data = existing?.status === 'PENDING_ARTISAN_APPROVAL'
      ? { status: 'ACTIVE' as const, approvedAt: new Date(), rejectedAt: null }
      : { status: 'PENDING_COMMUNITY_APPROVAL' as const, initiatedBy: 'ARTISAN' as const, approvedAt: null, rejectedAt: null };
    const m = existing
      ? await prisma.communityArtisan.update({ where: { id: existing.id }, data })
      : await prisma.communityArtisan.create({ data: { communityId: community.id, artisanId: req.authUser.id, ...data, initiatedBy: 'ARTISAN' } });
    return reply.status(existing ? 200 : 201).send(ok({ id: m.id, status: m.status }));
  });

  app.post<{ Params: { id: string } }>('/:id/accept', { preHandler: requireArtisan }, async (req, reply) => {
    const claimed = await prisma.communityArtisan.updateMany({
      where: { id: req.params.id, artisanId: req.authUser.id, status: 'PENDING_ARTISAN_APPROVAL', community: { isActive: true } },
      data: { status: 'ACTIVE', approvedAt: new Date() },
    });
    if (claimed.count === 0) return reply.status(409).send(fail('NOT_PENDING', 'This invite is no longer open.'));
    return reply.send(ok({ id: req.params.id, status: 'ACTIVE' }));
  });

  app.delete<{ Params: { id: string } }>('/:id', { preHandler: requireArtisan }, async (req, reply) => {
    const m = await prisma.communityArtisan.findFirst({ where: { id: req.params.id, artisanId: req.authUser.id } });
    if (!m) return reply.status(404).send(fail('NOT_FOUND', 'Membership not found.'));
    await prisma.communityArtisan.delete({ where: { id: m.id } });
    return reply.send(ok({ id: m.id, removed: true }));
  });
};

export default artisanCommunityRoutes;
