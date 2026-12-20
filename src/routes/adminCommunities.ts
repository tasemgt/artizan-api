// src/routes/adminCommunities.ts
// Super-admin community management (all requireAdmin), at /admin/communities:
//
// - GET   /                 list: ?search, ?type, ?status=active|inactive, paged
// - GET   /suggestions      names users typed under "My community isn't listed"
// - GET   /:id              one community: stats + recent requests
// - POST  /                 add
// - PATCH /:id              edit, or deactivate/reactivate (isActive)
// - GET   /:id/accounts     the community's dashboard accounts (admin / security)
// - POST  /:id/accounts     add one (name, email, role, password)
// - PATCH /accounts/:accountId   rename, change role, reset password, (de)activate
//
// Communities are never deleted: requests point at them. Deactivating hides
// one from the app's list.

import { FastifyPluginAsync } from 'fastify';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../server';
import { ok, fail, parsePagination, paginationMeta, toSlug, hashPassword } from '../utils/helpers';
import { requireAdmin } from '../middleware/auth';
import { pointCoords } from './communities';

const accountFields = {
  name:     z.string().trim().min(2, 'Name is too short.').max(100),
  email:    z.string().trim().toLowerCase().email('Enter a valid email address.'),
  role:     z.enum(['ADMIN', 'SECURITY']),
  password: z.string().min(8, 'Password must be at least 8 characters.').max(128),
};
const createAccountSchema = z.object(accountFields);
const updateAccountSchema = z.object({
  name:     accountFields.name.optional(),
  role:     accountFields.role.optional(),
  password: accountFields.password.optional(),
  isActive: z.boolean().optional(),
}).refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change.' });

// Never send the password hash.
const accountSelect = { id: true, communityId: true, name: true, email: true, role: true, isActive: true, createdAt: true } as const;

const TYPES = ['RESIDENTIAL', 'OFFICE_PARK', 'CORPORATE_CAMPUS', 'OTHER'] as const;
const IN_PROGRESS = ['PENDING', 'ARTISAN_ACCEPTED', 'ARTISAN_ARRIVED', 'ARTISAN_COMPLETED'] as const;

const baseFields = {
  name:      z.string().trim().min(2, 'Name is too short.').max(120),
  type:      z.enum(TYPES),
  address:   z.string().trim().min(3, 'Address is too short.').max(255),
  latitude:  z.number().min(-90).max(90).nullable(),
  longitude: z.number().min(-180).max(180).nullable(),
};
// A map location is both coordinates or neither.
const bothOrNeither = (d: { latitude?: number | null; longitude?: number | null }) =>
  (d.latitude == null) === (d.longitude == null);
const LOCATION_MSG = { message: 'Give both latitude and longitude, or neither.', path: ['latitude'] };

const createSchema = z.object({
  ...baseFields,
  latitude: baseFields.latitude.optional(),
  longitude: baseFields.longitude.optional(),
}).refine(bothOrNeither, LOCATION_MSG);

const updateSchema = z.object({
  name: baseFields.name.optional(),
  type: baseFields.type.optional(),
  address: baseFields.address.optional(),
  latitude: baseFields.latitude.optional(),
  longitude: baseFields.longitude.optional(),
  isActive: z.boolean().optional(),
}).refine((d) => (d.latitude === undefined) === (d.longitude === undefined) && bothOrNeither(d), LOCATION_MSG);

const geoPoint = (latitude: number, longitude: number) => ({ type: 'Point', coordinates: [longitude, latitude] });

async function uniqueSlug(name: string, excludeId?: string) {
  const base = toSlug(name) || 'community';
  for (let n = 1; ; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    const taken = await prisma.community.findFirst({ where: { slug, ...(excludeId ? { NOT: { id: excludeId } } : {}) } });
    if (!taken) return slug;
  }
}

function serialize(c: any, stats?: { requests: number; inProgress: number; completed: number }) {
  return {
    id: c.id,
    name: c.name,
    slug: c.slug,
    type: c.type,
    address: c.address,
    location: pointCoords(c.geoLocation),
    isActive: c.isActive,
    createdAt: c.createdAt,
    ...(stats ? { stats } : {}),
  };
}

const personSelect = { id: true, firstName: true, lastName: true, email: true, profileImageUrl: true } as const;

const adminCommunitiesRoutes: FastifyPluginAsync = async (app) => {

  app.get('/', { preHandler: requireAdmin }, async (req, reply) => {
    const q = req.query as { search?: string; type?: string; status?: string };
    const { page, limit, skip } = parsePagination(req.query);
    const search = q.search?.trim();

    const where: Prisma.CommunityWhereInput = {
      ...(q.status === 'active' ? { isActive: true } : q.status === 'inactive' ? { isActive: false } : {}),
      ...((TYPES as readonly string[]).includes(q.type ?? '') ? { type: q.type as (typeof TYPES)[number] } : {}),
      ...(search ? {
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { address: { contains: search, mode: 'insensitive' } },
        ],
      } : {}),
    };

    const [rows, total] = await Promise.all([
      prisma.community.findMany({ where, skip, take: limit, orderBy: { name: 'asc' } }),
      prisma.community.count({ where }),
    ]);

    // Request counts for this page, in one grouped query.
    const ids = rows.map((r) => r.id);
    const groups = ids.length
      ? await prisma.serviceRequest.groupBy({ by: ['communityId', 'status'], where: { communityId: { in: ids } }, _count: true })
      : [];
    const statsFor = (id: string) => {
      const mine = groups.filter((g) => g.communityId === id);
      const sum = (pred: (s: string) => boolean) => mine.filter((g) => pred(g.status)).reduce((n, g) => n + g._count, 0);
      return {
        requests: sum(() => true),
        inProgress: sum((s) => (IN_PROGRESS as readonly string[]).includes(s)),
        completed: sum((s) => s === 'COMPLETED'),
      };
    };

    return reply.send(ok(rows.map((r) => serialize(r, statsFor(r.id))), paginationMeta(total, page, limit)));
  });

  // Free-text names from "My community isn't listed", most requested first,
  // leaving out names that now match a community (case-insensitive).
  app.get('/suggestions', { preHandler: requireAdmin }, async (_req, reply) => {
    const rows = await prisma.$queryRaw<{ name: string; requests: bigint; last_requested_at: Date }[]>`
      SELECT MIN(TRIM(sr."communityNameFreeText")) AS name,
             COUNT(*) AS requests,
             MAX(sr."createdAt") AS last_requested_at
      FROM service_requests sr
      WHERE sr."communityId" IS NULL
        AND sr."communityNameFreeText" IS NOT NULL
        AND TRIM(sr."communityNameFreeText") <> ''
        AND NOT EXISTS (
          SELECT 1 FROM communities c
          WHERE LOWER(c.name) = LOWER(TRIM(sr."communityNameFreeText"))
        )
      GROUP BY LOWER(TRIM(sr."communityNameFreeText"))
      ORDER BY COUNT(*) DESC, MAX(sr."createdAt") DESC
      LIMIT 50`;
    return reply.send(ok(rows.map((r) => ({
      name: r.name,
      requests: Number(r.requests),
      lastRequestedAt: r.last_requested_at,
    }))));
  });

  app.get<{ Params: { id: string } }>('/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const community = await prisma.community.findUnique({ where: { id: req.params.id } });
    if (!community) return reply.status(404).send(fail('NOT_FOUND', 'Community not found.'));

    const [groups, recent] = await Promise.all([
      prisma.serviceRequest.groupBy({ by: ['status'], where: { communityId: community.id }, _count: true }),
      prisma.serviceRequest.findMany({
        where: { communityId: community.id },
        orderBy: { createdAt: 'desc' },
        take: 10,
        include: {
          user: { select: personSelect },
          artisan: { select: personSelect },
          category: { select: { id: true, name: true } },
        },
      }),
    ]);
    const sum = (pred: (s: string) => boolean) => groups.filter((g) => pred(g.status)).reduce((n, g) => n + g._count, 0);

    return reply.send(ok({
      ...serialize(community, {
        requests: sum(() => true),
        inProgress: sum((s) => (IN_PROGRESS as readonly string[]).includes(s)),
        completed: sum((s) => s === 'COMPLETED'),
      }),
      recentRequests: recent.map((sr) => ({
        id: sr.id,
        status: sr.status,
        createdAt: sr.createdAt,
        user: sr.user,
        artisan: sr.artisan,
        category: sr.category,
      })),
    }));
  });

  app.post('/', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send(fail('VALIDATION_ERROR', 'Please check the community details.', parsed.error.flatten().fieldErrors));
    }
    const { name, type, address, latitude, longitude } = parsed.data;

    const clash = await prisma.community.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } });
    if (clash) return reply.status(409).send(fail('DUPLICATE_NAME', 'A community with this name already exists.'));

    const community = await prisma.community.create({
      data: {
        name, type, address,
        slug: await uniqueSlug(name),
        geoLocation: latitude != null && longitude != null ? geoPoint(latitude, longitude) : Prisma.DbNull,
      },
    });
    return reply.status(201).send(ok(serialize(community, { requests: 0, inProgress: 0, completed: 0 })));
  });

  app.patch<{ Params: { id: string } }>('/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send(fail('VALIDATION_ERROR', 'Please check the community details.', parsed.error.flatten().fieldErrors));
    }
    const existing = await prisma.community.findUnique({ where: { id: req.params.id } });
    if (!existing) return reply.status(404).send(fail('NOT_FOUND', 'Community not found.'));

    const { name, type, address, latitude, longitude, isActive } = parsed.data;
    if (name && name.toLowerCase() !== existing.name.toLowerCase()) {
      const clash = await prisma.community.findFirst({
        where: { name: { equals: name, mode: 'insensitive' }, NOT: { id: existing.id } },
      });
      if (clash) return reply.status(409).send(fail('DUPLICATE_NAME', 'A community with this name already exists.'));
    }

    const community = await prisma.community.update({
      where: { id: existing.id },
      data: {
        ...(name !== undefined && name !== existing.name ? { name, slug: await uniqueSlug(name, existing.id) } : {}),
        ...(type !== undefined ? { type } : {}),
        ...(address !== undefined ? { address } : {}),
        ...(isActive !== undefined ? { isActive } : {}),
        ...(latitude !== undefined
          ? { geoLocation: latitude != null && longitude != null ? geoPoint(latitude, longitude) : Prisma.DbNull }
          : {}),
      },
    });
    return reply.send(ok(serialize(community)));
  });


  // ── Community dashboard accounts ───────────────────────────────────
  app.get<{ Params: { id: string } }>('/:id/accounts', { preHandler: requireAdmin }, async (req, reply) => {
    const community = await prisma.community.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!community) return reply.status(404).send(fail('NOT_FOUND', 'Community not found.'));
    const accounts = await prisma.communityAdmin.findMany({
      where: { communityId: community.id },
      select: accountSelect,
      orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }],
    });
    return reply.send(ok(accounts));
  });

  app.post<{ Params: { id: string } }>('/:id/accounts', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = createAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send(fail('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Invalid input.', parsed.error.flatten().fieldErrors));
    }
    const community = await prisma.community.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!community) return reply.status(404).send(fail('NOT_FOUND', 'Community not found.'));
    const { name, email, role, password } = parsed.data;
    const taken = await prisma.communityAdmin.findFirst({ where: { email: { equals: email, mode: 'insensitive' } }, select: { id: true } });
    if (taken) return reply.status(409).send(fail('EMAIL_TAKEN', 'A community account with that email already exists.'));
    const account = await prisma.communityAdmin.create({
      data: { communityId: community.id, name, email, role, passwordHash: await hashPassword(password) },
      select: accountSelect,
    });
    return reply.status(201).send(ok(account));
  });

  app.patch<{ Params: { accountId: string } }>('/accounts/:accountId', { preHandler: requireAdmin }, async (req, reply) => {
    const parsed = updateAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send(fail('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Invalid input.', parsed.error.flatten().fieldErrors));
    }
    const existing = await prisma.communityAdmin.findUnique({ where: { id: req.params.accountId }, select: { id: true } });
    if (!existing) return reply.status(404).send(fail('NOT_FOUND', 'Account not found.'));
    const { password, ...rest } = parsed.data;
    const account = await prisma.communityAdmin.update({
      where: { id: existing.id },
      data: { ...rest, ...(password ? { passwordHash: await hashPassword(password) } : {}) },
      select: accountSelect,
    });
    // A deactivated account is refused on its next call (requireActiveStaff
    // in accessCodes.ts) and can't log in or refresh its session.
    return reply.send(ok(account));
  });
};

export default adminCommunitiesRoutes;
