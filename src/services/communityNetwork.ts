// src/services/communityNetwork.ts
// Shared pieces of the community Artisan Network (CommunityArtisan rows).
//
// A membership links one artisan to one community:
//   PENDING_COMMUNITY_APPROVAL  the artisan applied; a community admin decides
//   PENDING_ARTISAN_APPROVAL    the community invited; the artisan decides
//   ACTIVE                      in the network ("Trusted by <community>")
//   REJECTED                    application turned down (they may apply again)
// If one side asks while the other side's request is pending, it becomes
// ACTIVE at once (both have agreed). Removing, leaving, withdrawing and
// declining delete the row, so either side can start again later.
//
// Membership never blocks matching: it only adds the badge and puts the
// artisan first in nearby searches close to that community.

import { Prisma } from '@prisma/client';
import { prisma } from '../server';

export const NETWORK_NOTIFICATION = 'COMMUNITY_NETWORK';

// What a community's staff see of an artisan (no email, location or wallet).
export const networkArtisanSelect = {
  id: true, firstName: true, lastName: true, username: true, profileImageUrl: true,
  phoneNumber: true, rating: true, totalRatings: true, verificationStatus: true, isActive: true,
  shortDescription: true, createdAt: true,
  category: { select: { id: true, name: true, icon: true } },
} satisfies Prisma.ArtisanSelect;

/** Completed jobs per artisan inside one community. */
export async function jobsInCommunity(communityId: string, artisanIds: string[]): Promise<Map<string, number>> {
  if (!artisanIds.length) return new Map();
  const rows = await prisma.serviceRequest.groupBy({
    by: ['artisanId'],
    where: { communityId, status: 'COMPLETED', artisanId: { in: artisanIds }, deletedAt: null },
    _count: { _all: true },
  });
  return new Map(rows.map((r) => [r.artisanId as string, r._count._all]));
}

export async function notifyArtisan(artisanId: string, title: string, body: string, communityId: string) {
  await prisma.notification.create({
    data: { recipientId: artisanId, recipientType: 'ARTISAN', title, body, data: { type: NETWORK_NOTIFICATION, communityId } },
  });
}

// Communities whose map pin is within this distance of a user count as
// "where the user is" for the network preference in nearby search.
export const NEARBY_COMMUNITY_KM = 1.5;
