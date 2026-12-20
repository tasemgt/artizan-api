// src/routes/communities.ts
// GET /communities — the active communities a user can request from
// (MatchingArea's "Select Your Community" list). With ?latitude&longitude,
// communities that have a map location come first, nearest first, each with
// distanceKm; the rest follow alphabetically. ?search filters by name or
// address.
//
// Admins manage communities through /admin/communities (adminCommunities.ts).
// Membership (CommunityArtisan), community admins and points aren't used yet:
// any matched artisan can take a community request.

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { prisma } from '../server';
import { ok, fail, haversineKm } from '../utils/helpers';
import { requireRole, requireCommunityStaff } from '../middleware/auth';

const listSchema = z.object({
  latitude:  z.coerce.number().min(-90).max(90).optional(),
  longitude: z.coerce.number().min(-180).max(180).optional(),
  search:    z.string().trim().max(100).optional(),
});

export type GeoPoint = { type: 'Point'; coordinates: [number, number] };

// [longitude, latitude], like every other geoLocation in the API.
export function pointCoords(geo: unknown): { latitude: number; longitude: number } | null {
  const c = (geo as GeoPoint | null)?.coordinates;
  if (!Array.isArray(c) || c.length !== 2 || typeof c[0] !== 'number' || typeof c[1] !== 'number') return null;
  return { longitude: c[0], latitude: c[1] };
}

const communitiesRoutes: FastifyPluginAsync = async (app) => {

  app.get('/', { preHandler: requireRole('user', 'artisan') }, async (req, reply) => {
    const parsed = listSchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.status(400).send(fail('VALIDATION_ERROR', 'Invalid query.', parsed.error.flatten().fieldErrors));
    }
    const { latitude, longitude, search } = parsed.data;

    const rows = await prisma.community.findMany({
      where: {
        isActive: true,
        ...(search ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' as const } },
            { address: { contains: search, mode: 'insensitive' as const } },
          ],
        } : {}),
      },
      select: { id: true, name: true, type: true, address: true, geoLocation: true },
      orderBy: { name: 'asc' },
    });

    const hasOrigin = latitude != null && longitude != null;
    const data = rows.map((c) => {
      const at = pointCoords(c.geoLocation);
      return {
        ...c,
        distanceKm: hasOrigin && at
          ? Math.round(haversineKm(latitude!, longitude!, at.latitude, at.longitude) * 10) / 10
          : null,
      };
    });
    if (hasOrigin) {
      // Located ones nearest first; unlocated keep their alphabetical order.
      data.sort((a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity));
    }

    return reply.send(ok(data));
  });


  // ── GET /mine — the logged-in community staff member's own community ──
  // For the dashboard's Community Profile page and sidebar: details, the
  // member's own account, activity numbers and (for community admins) the
  // community's dashboard team. Staff can only ever see their own.
  app.get('/mine', { preHandler: requireCommunityStaff }, async (req, reply) => {
    const me = await prisma.communityAdmin.findFirst({
      where: { id: req.authUser.id, isActive: true, community: { isActive: true } },
      include: { community: true },
    });
    if (!me) return reply.status(401).send(fail('UNAUTHORIZED', 'This account is no longer active.'));
    const c = me.community;
    const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
    const where = { communityId: c.id, deletedAt: null };

    const [byStatus, thisMonth, artisans, gateChecks, team] = await Promise.all([
      prisma.serviceRequest.groupBy({ by: ['status'], where, _count: { _all: true } }),
      prisma.serviceRequest.count({ where: { ...where, createdAt: { gte: monthStart } } }),
      prisma.serviceRequest.findMany({ where: { ...where, artisanId: { not: null }, acceptedAt: { not: null } }, distinct: ['artisanId'], select: { artisanId: true } }),
      prisma.serviceRequest.count({ where: { ...where, accessCodeUsedAt: { not: null } } }),
      me.role === 'ADMIN'
        ? prisma.communityAdmin.findMany({
            where: { communityId: c.id },
            select: { id: true, name: true, email: true, role: true, isActive: true, createdAt: true },
            orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }],
          })
        : Promise.resolve(null),
    ]);
    const count = (statuses: string[]) => byStatus.filter((r) => statuses.includes(r.status)).reduce((n, r) => n + r._count._all, 0);

    return reply.send(ok({
      community: {
        id: c.id, name: c.name, type: c.type, address: c.address,
        location: pointCoords(c.geoLocation), createdAt: c.createdAt,
      },
      me: { id: me.id, name: me.name, email: me.email, role: me.role, createdAt: me.createdAt },
      stats: {
        totalRequests: byStatus.reduce((n, r) => n + r._count._all, 0),
        thisMonth,
        inProgress: count(['PENDING', 'ARTISAN_ACCEPTED', 'ARTISAN_ARRIVED', 'ARTISAN_COMPLETED']),
        completed: count(['COMPLETED']),
        cancelled: count(['USER_CANCELLED', 'ARTISAN_CANCELLED', 'ARTISAN_REJECTED', 'EXPIRED']),
        artisansServed: artisans.length,
        gateChecks,
      },
      team,
    }));
  });
};

export default communitiesRoutes;
