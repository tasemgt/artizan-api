// src/services/suspension.ts
// Ids of suspended users and artisans (isActive=false), kept in memory so the
// auth guard can refuse their requests at once without a DB query per call.
// Loaded on startup, re-read every minute, updated immediately when a super
// admin suspends or reinstates someone. Login and token refresh already
// refuse inactive accounts on their own.

import { prisma } from '../server';

const suspended = new Set<string>();

export function isSuspended(id: string): boolean {
  return suspended.has(id);
}

export function markSuspended(id: string, value: boolean): void {
  if (value) suspended.add(id); else suspended.delete(id);
}

async function loadSuspended(): Promise<void> {
  const [users, artisans] = await Promise.all([
    prisma.user.findMany({ where: { isActive: false }, select: { id: true } }),
    prisma.artisan.findMany({ where: { isActive: false }, select: { id: true } }),
  ]);
  suspended.clear();
  for (const { id } of [...users, ...artisans]) suspended.add(id);
}

export function startSuspensionRefresh(log: (e: unknown) => void): void {
  loadSuspended().catch(log);
  setInterval(() => { loadSuspended().catch(log); }, 60_000).unref();
}

export const SUSPENDED_MESSAGE = 'Your account has been suspended. Please contact Artizan support.';
