// src/routes/auth.community.ts
// Community admin/security login + session refresh. No public registration:
// a super admin creates these accounts on the dashboard's Communities page
// (POST /admin/communities/:id/accounts).

import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { prisma } from '../server';
import { verifyPassword, ok, fail } from '../utils/helpers';
import { signTokens, sanitiseUser } from '../services/authService';

const loginSchema = z.object({
  email:    z.string().email(),
  password: z.string().min(1),
});

const refreshSchema = z.object({ refreshToken: z.string().min(1) });

const roleFor = (r: 'ADMIN' | 'SECURITY') => (r === 'ADMIN' ? 'community_admin' : 'community_security');

const authCommunityRoutes: FastifyPluginAsync = async (app) => {

  app.post('/login', async (req, reply) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send(fail('VALIDATION_ERROR', 'Invalid input.', parsed.error.flatten().fieldErrors));
    }
    const { email, password } = parsed.data;

    const admin = await prisma.communityAdmin.findFirst({
      where: { email: { equals: email.trim(), mode: 'insensitive' }, isActive: true },
      include: { community: { select: { id: true, name: true, isActive: true } } },
    });
    if (!admin || !(await verifyPassword(password, admin.passwordHash))) {
      return reply.status(401).send(fail('INVALID_CREDENTIALS', 'Incorrect email or password.'));
    }
    if (!admin.community.isActive) {
      return reply.status(403).send(fail('COMMUNITY_INACTIVE', 'This community has been deactivated. Contact Artizan support.'));
    }

    const role = roleFor(admin.role);
    const { token, refreshToken } = signTokens(app, { id: admin.id, role });
    const { community, ...rest } = admin;
    return reply.send(
      ok({ token, refreshToken, user: { ...sanitiseUser(rest), role, community: { id: community.id, name: community.name } } }),
    );
  });

  // ── POST /refresh — new tokens from a refresh token ────────────────
  // Refused once the account or its community has been deactivated.
  app.post('/refresh', async (req, reply) => {
    const parsed = refreshSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(fail('VALIDATION_ERROR', 'Refresh token required.'));
    try {
      const decoded = app.jwt.verify(parsed.data.refreshToken) as { id: string; type?: string };
      if (decoded.type !== 'refresh') throw new Error('Not a refresh token');
      const admin = await prisma.communityAdmin.findFirst({
        where: { id: decoded.id, isActive: true, community: { isActive: true } },
      });
      if (!admin) return reply.status(401).send(fail('UNAUTHORIZED', 'Invalid session.'));
      return reply.send(ok(signTokens(app, { id: admin.id, role: roleFor(admin.role) })));
    } catch {
      return reply.status(401).send(fail('UNAUTHORIZED', 'Invalid or expired refresh token.'));
    }
  });

};

export default authCommunityRoutes;
