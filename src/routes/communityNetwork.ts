// src/routes/communityNetwork.ts
// The community admin's side of the Artisan Network (dashboard page), at
// /api/v1/community-network. Community admins only, own community only.
//
// - GET    /                  memberships: ?status=ACTIVE|PENDING_COMMUNITY_APPROVAL|PENDING_ARTISAN_APPROVAL|REJECTED
// - GET    /discover          ?search= → approved artisans by name/username/trade;
//                             no search → artisans who have worked in the community
// - POST   /invite            { artisanId }  (accepts at once if they already applied)
// - POST   /:id/approve       an application
// - POST   /:id/reject        an application
// - DELETE /:id               remove a member, or cancel an invite
// See services/communityNetwork.ts for the states.

import { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { MembershipStatus } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../server';
import { ok, fail } from '../utils/helpers';
import { requireCommunityAdmin } from '../middleware/auth';
import { networkArtisanSelect, jobsInCommunity, notifyArtisan } from '../services/communityNetwork';

class RouteError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

// Re-checked on every call, so a deactivated account stops working at once.
async function staffCommunity(req: FastifyRequest) {
  const me = await prisma.communityAdmin.findFirst({
    where: { id: req.authUser.id, isActive: true, community: { isActive: true } },
    include: { community: { select: { id: true, name: true } } },
  });
  if (!me) throw new RouteError(401, 'UNAUTHORIZED', 'This account is no longer active.');
  return me.community;
}

async function membershipOf(communityId: string, id: string) {
  const m = await prisma.communityArtisan.findFirst({
    where: { id, communityId },
    include: { artisan: { select: { id: true, firstName: true } } },
  });
  if (!m) throw new RouteError(404, 'NOT_FOUND', 'Membership not found.');
  return m;
}

const STATUSES = ['ACTIVE', 'PENDING_COMMUNITY_APPROVAL', 'PENDING_ARTISAN_APPROVAL', 'REJECTED'] as const;

const communityNetworkRoutes: FastifyPluginAsync = async (app) => {
  // One error handler for the RouteErrors thrown below.
  const run = (fn: (req: any, reply: any) => Promise<any>) => async (req: any, reply: any) => {
    try { return await fn(req, reply); } catch (e) {
      if (e instanceof RouteError) return reply.status(e.statusCode).send(fail(e.code, e.message));
      throw e;
    }
  };

  // ── GET / — the network, by status ─────────────────────────────────
  app.get('/', { preHandler: requireCommunityAdmin }, run(async (req, reply) => {
    const community = await staffCommunity(req);
    const q = req.query as { status?: string };
    const status = (STATUSES as readonly string[]).includes(q.status ?? '') ? (q.status as MembershipStatus) : undefined;
    const [rows, counts] = await Promise.all([
      prisma.communityArtisan.findMany({
        where: { communityId: community.id, ...(status ? { status } : {}) },
        include: { artisan: { select: networkArtisanSelect } },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.communityArtisan.groupBy({ by: ['status'], where: { communityId: community.id }, _count: { _all: true } }),
    ]);
    const jobs = await jobsInCommunity(community.id, rows.map((r) => r.artisanId));
    return reply.send(ok({
      memberships: rows.map((r) => ({
        id: r.id, status: r.status, initiatedBy: r.initiatedBy, createdAt: r.createdAt,
        approvedAt: r.approvedAt, rejectedAt: r.rejectedAt,
        artisan: r.artisan, jobsHere: jobs.get(r.artisanId) ?? 0,
      })),
      counts: Object.fromEntries(STATUSES.map((s) => [s, counts.find((c) => c.status === s)?._count._all ?? 0])),
    }));
  }));

  // ── GET /discover — artisans to invite ─────────────────────────────
  app.get('/discover', { preHandler: requireCommunityAdmin }, run(async (req, reply) => {
    const community = await staffCommunity(req);
    const search = ((req.query as { search?: string }).search ?? '').trim();
    const base = { isActive: true, deletedAt: null, verificationStatus: 'APPROVED' as const };

    let artisans;
    if (search) {
      artisans = await prisma.artisan.findMany({
        where: {
          ...base,
          OR: [
            { firstName: { contains: search, mode: 'insensitive' } },
            { lastName: { contains: search, mode: 'insensitive' } },
            { username: { contains: search, mode: 'insensitive' } },
            { category: { name: { contains: search, mode: 'insensitive' } } },
          ],
        },
        select: networkArtisanSelect,
        orderBy: [{ rating: 'desc' }, { totalRatings: 'desc' }],
        take: 40,
      });
    } else {
      // Worked here before: anyone who took a job in this community.
      const worked = await prisma.serviceRequest.findMany({
        where: { communityId: community.id, artisanId: { not: null }, acceptedAt: { not: null }, deletedAt: null },
        distinct: ['artisanId'],
        select: { artisanId: true },
      });
      artisans = await prisma.artisan.findMany({
        where: { ...base, id: { in: worked.map((w) => w.artisanId as string) } },
        select: networkArtisanSelect,
      });
    }
    const ids = artisans.map((a) => a.id);
    const [jobs, memberships] = await Promise.all([
      jobsInCommunity(community.id, ids),
      prisma.communityArtisan.findMany({ where: { communityId: community.id, artisanId: { in: ids } }, select: { id: true, artisanId: true, status: true } }),
    ]);
    const byArtisan = new Map(memberships.map((m) => [m.artisanId, m]));
    const list = artisans
      .map((a) => ({ artisan: a, jobsHere: jobs.get(a.id) ?? 0, membership: byArtisan.get(a.id) ?? null }))
      // Worked-here list: most jobs here first.
      .sort((x, y) => (search ? 0 : y.jobsHere - x.jobsHere));
    return reply.send(ok({ mode: search ? 'search' : 'workedHere', artisans: list }));
  }));

  // ── POST /invite ───────────────────────────────────────────────────
  app.post('/invite', { preHandler: requireCommunityAdmin }, run(async (req, reply) => {
    const community = await staffCommunity(req);
    const parsed = z.object({ artisanId: z.string().uuid() }).safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(fail('VALIDATION_ERROR', 'artisanId is required.'));
    const artisan = await prisma.artisan.findFirst({
      where: { id: parsed.data.artisanId, isActive: true, deletedAt: null, verificationStatus: 'APPROVED' },
      select: { id: true, firstName: true },
    });
    if (!artisan) return reply.status(404).send(fail('NOT_FOUND', 'Artisan not found or not approved.'));

    const existing = await prisma.communityArtisan.findUnique({
      where: { communityId_artisanId: { communityId: community.id, artisanId: artisan.id } },
    });
    if (existing?.status === 'ACTIVE') return reply.status(409).send(fail('ALREADY_MEMBER', `${artisan.firstName} is already in your network.`));
    if (existing?.status === 'PENDING_ARTISAN_APPROVAL') return reply.status(409).send(fail('ALREADY_INVITED', `${artisan.firstName} has already been invited.`));

    if (existing?.status === 'PENDING_COMMUNITY_APPROVAL') {
      // They applied already: inviting them is agreeing.
      const m = await prisma.communityArtisan.update({ where: { id: existing.id }, data: { status: 'ACTIVE', approvedAt: new Date(), rejectedAt: null } });
      await notifyArtisan(artisan.id, `You're in ${community.name}'s network`, `${community.name} approved your request. Their residents will see you as a trusted artisan.`, community.id);
      return reply.send(ok({ id: m.id, status: m.status }));
    }

    const m = existing
      ? await prisma.communityArtisan.update({ where: { id: existing.id }, data: { status: 'PENDING_ARTISAN_APPROVAL', initiatedBy: 'COMMUNITY', approvedAt: null, rejectedAt: null } })
      : await prisma.communityArtisan.create({ data: { communityId: community.id, artisanId: artisan.id, status: 'PENDING_ARTISAN_APPROVAL', initiatedBy: 'COMMUNITY' } });
    await notifyArtisan(artisan.id, `${community.name} invited you`, `${community.name} wants you in their trusted Artisan Network. Open Profile → My Communities to accept.`, community.id);
    return reply.status(201).send(ok({ id: m.id, status: m.status }));
  }));

  // ── POST /:id/approve | /:id/reject — applications ─────────────────
  for (const action of ['approve', 'reject'] as const) {
    app.post<{ Params: { id: string } }>(`/:id/${action}`, { preHandler: requireCommunityAdmin }, run(async (req, reply) => {
      const community = await staffCommunity(req);
      const m = await membershipOf(community.id, req.params.id);
      const claimed = await prisma.communityArtisan.updateMany({
        where: { id: m.id, status: 'PENDING_COMMUNITY_APPROVAL' },
        data: action === 'approve'
          ? { status: 'ACTIVE', approvedAt: new Date(), rejectedAt: null }
          : { status: 'REJECTED', rejectedAt: new Date() },
      });
      if (claimed.count === 0) throw new RouteError(409, 'NOT_PENDING', 'This application has already been decided.');
      if (action === 'approve') {
        await notifyArtisan(m.artisanId, `You're in ${community.name}'s network`, `${community.name} approved your request. Their residents will see you as a trusted artisan.`, community.id);
      } else {
        await notifyArtisan(m.artisanId, `${community.name} request not approved`, `${community.name} didn't approve your request to join their network this time.`, community.id);
      }
      return reply.send(ok({ id: m.id, status: action === 'approve' ? 'ACTIVE' : 'REJECTED' }));
    }));
  }

  // ── DELETE /:id — remove a member / cancel an invite / clear ───────
  app.delete<{ Params: { id: string } }>('/:id', { preHandler: requireCommunityAdmin }, run(async (req, reply) => {
    const community = await staffCommunity(req);
    const m = await membershipOf(community.id, req.params.id);
    await prisma.communityArtisan.delete({ where: { id: m.id } });
    if (m.status === 'ACTIVE') {
      await notifyArtisan(m.artisanId, `Removed from ${community.name}'s network`, `${community.name} has removed you from their trusted Artisan Network.`, community.id);
    }
    return reply.send(ok({ id: m.id, removed: true }));
  }));
};

export default communityNetworkRoutes;
