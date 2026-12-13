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
import { requireRole } from '../middleware/auth';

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

};

export default communitiesRoutes;
