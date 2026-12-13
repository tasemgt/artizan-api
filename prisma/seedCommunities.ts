// prisma/seedCommunities.ts
// Copies the 10 test communities the app used to have built in
// (artizan-app's old DUMMY_COMMUNITIES) into the communities table, so
// testing keeps the same list once the app reads it from the API.
// Map locations are approximate. Skips any name that already exists, so it's
// safe to run again.
// Run with: npm run db:seed:communities

import { PrismaClient, CommunityType } from '@prisma/client';
import { toSlug } from '../src/utils/helpers';

const prisma = new PrismaClient();

const COMMUNITIES: { name: string; type: CommunityType; address: string; lat: number; lng: number }[] = [
  { name: 'Banana Island Estate',       type: 'RESIDENTIAL',      address: 'Banana Island, Ikoyi, Lagos',           lat: 6.4500, lng: 3.4430 },
  { name: 'Lekki Gardens Estate',       type: 'RESIDENTIAL',      address: 'Ajah, Lekki, Lagos',                    lat: 6.4670, lng: 3.5700 },
  { name: 'Chevron Drive Estate',       type: 'RESIDENTIAL',      address: 'Chevron Drive, Lekki, Lagos',           lat: 6.4410, lng: 3.5230 },
  { name: 'Victoria Garden City (VGC)', type: 'RESIDENTIAL',      address: 'Ajah, Lekki, Lagos',                    lat: 6.4710, lng: 3.5560 },
  { name: 'Cocoland Estate',            type: 'RESIDENTIAL',      address: 'Soluyi, Gbagada, Lagos',                lat: 6.5560, lng: 3.3870 },
  { name: 'Chevron Towers Office Park', type: 'OFFICE_PARK',      address: 'Chevron Drive, Lekki, Lagos',           lat: 6.4420, lng: 3.5250 },
  { name: 'Heritage Place',             type: 'OFFICE_PARK',      address: 'Ajose Adeogun, Victoria Island, Lagos', lat: 6.4320, lng: 3.4200 },
  { name: 'MTN Campus',                 type: 'CORPORATE_CAMPUS', address: 'Adeola Odeku, Victoria Island, Lagos',  lat: 6.4300, lng: 3.4160 },
  { name: 'Femi Okunnu Estate',         type: 'RESIDENTIAL',      address: 'Lekki Phase 1, Lagos',                  lat: 6.4520, lng: 3.4930 },
  { name: 'Northern Foreshore Estate',  type: 'RESIDENTIAL',      address: 'Lekki, Lagos',                          lat: 6.4480, lng: 3.4900 },
];

async function main() {
  let added = 0;
  for (const c of COMMUNITIES) {
    const exists = await prisma.community.findFirst({ where: { name: { equals: c.name, mode: 'insensitive' } } });
    if (exists) continue;
    await prisma.community.create({
      data: {
        name: c.name,
        slug: toSlug(c.name),
        type: c.type,
        address: c.address,
        geoLocation: { type: 'Point', coordinates: [c.lng, c.lat] },
      },
    });
    added++;
  }
  console.log(`Communities: ${added} added, ${COMMUNITIES.length - added} already there.`);
}

main().finally(() => prisma.$disconnect());
