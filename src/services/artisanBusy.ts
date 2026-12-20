// src/services/artisanBusy.ts
// An artisan is "busy" while they are on a job: they accepted a request and
// haven't marked it done yet (on the way, or arrived and working). A busy
// artisan still shows on the user's map (marked busy) but can't be sent a
// new request, and can't accept another one until the current job is done.
// Once they mark the job done (ARTISAN_COMPLETED) they're free again, even
// while the user is still to confirm.

import { prisma } from '../server';

export const BUSY_STATUSES = ['ARTISAN_ACCEPTED', 'ARTISAN_ARRIVED'] as const;

export const ARTISAN_BUSY_MESSAGE =
  'This artisan is on another job right now. Please pick another artisan or try again later.';

/** The ids, among `artisanIds`, of artisans currently on a job. */
export async function busyArtisanIds(artisanIds: string[], exceptRequestId?: string): Promise<Set<string>> {
  if (artisanIds.length === 0) return new Set();
  const rows = await prisma.serviceRequest.findMany({
    where: {
      artisanId: { in: artisanIds },
      status: { in: [...BUSY_STATUSES] },
      deletedAt: null,
      ...(exceptRequestId ? { id: { not: exceptRequestId } } : {}),
    },
    select: { artisanId: true },
    distinct: ['artisanId'],
  });
  return new Set(rows.map((r) => r.artisanId).filter((id): id is string => !!id));
}

export async function isArtisanBusy(artisanId: string, exceptRequestId?: string): Promise<boolean> {
  return (await busyArtisanIds([artisanId], exceptRequestId)).has(artisanId);
}
