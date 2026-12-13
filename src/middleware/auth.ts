// src/middleware/auth.ts
// Fastify preHandler hooks for JWT verification and role-based access control.

import { FastifyRequest, FastifyReply } from 'fastify';
import { isSuspended, SUSPENDED_MESSAGE } from '../services/suspension';

// Extend FastifyRequest to include the decoded JWT payload
declare module 'fastify' {
  interface FastifyRequest {
    authUser: {
      id:   string;
      // 'super_admin' matches the AdminRole enum's only value (SUPER_ADMIN)
      // and the artizan-admin frontend's existing role checks - not 'admin'.
      role: 'user' | 'artisan' | 'super_admin' | 'community_admin' | 'community_security';
    };
  }
}

// ── Verify JWT ────────────────────────────────────────────────────────
export async function verifyJwt(request: FastifyRequest, reply: FastifyReply) {
  try {
    await request.jwtVerify();
    request.authUser = (request.user as any);
  } catch {
    reply.status(401).send({
      success: false,
      error: { code: 'UNAUTHORIZED', message: 'Invalid or expired token.' },
    });
  }
}

// ── Role guards (factory) ─────────────────────────────────────────────
export const requireRole = (...roles: string[]) =>
  async (request: FastifyRequest, reply: FastifyReply) => {
    await verifyJwt(request, reply);
    if (reply.sent) return;
    // A suspended user/artisan is refused at once, even with a valid token.
    // The app logs out on this code.
    const role = request.authUser?.role;
    if ((role === 'user' || role === 'artisan') && isSuspended(request.authUser.id)) {
      return reply.status(401).send({
        success: false,
        error: { code: 'ACCOUNT_SUSPENDED', message: SUSPENDED_MESSAGE },
      });
    }
    if (!roles.includes(request.authUser?.role)) {
      reply.status(403).send({
        success: false,
        error: { code: 'FORBIDDEN', message: 'You do not have access to this resource.' },
      });
    }
  };

export const requireUser    = requireRole('user');
export const requireArtisan = requireRole('artisan');
export const requireAdmin   = requireRole('super_admin');
export const requireCommunityStaff = requireRole('community_admin', 'community_security');
export const requireCommunityAdmin = requireRole('community_admin');
