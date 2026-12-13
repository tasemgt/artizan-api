// src/routes/conversations.ts
// Chat between a user and an artisan (2026-12-13). Plain REST, polled by the
// app (~3s while a chat is open), same as the rest of the request lifecycle;
// no sockets yet.
//
// Lifecycle (see the Conversation model):
// - POST /            user opens a chat with a matched artisan: find-or-create
//                     the OPEN conversation for (user, artisan, category).
// - POST /service-requests links that conversation to the new request.
// - Once the linked request is finished/cancelled the conversation is CLOSED:
//   still readable, no new messages.

import { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { prisma } from '../server';
import { ok, fail } from '../utils/helpers';
import { requireUser, requireRole } from '../middleware/auth';
import { uploadChatImage, signChatImageUrls, CHAT_IMAGE_TYPES } from '../services/supabaseStorage';

const requireUserOrArtisan = requireRole('user', 'artisan');

export const TERMINAL_REQUEST_STATUSES = [
  'COMPLETED', 'USER_CANCELLED', 'ARTISAN_CANCELLED', 'ARTISAN_REJECTED', 'EXPIRED',
] as const;

const MAX_TEXT = 2000;
const openSchema = z.object({ artisanId: z.string().uuid(), categoryId: z.string().uuid() });
const textSchema = z.object({ text: z.string().trim().min(1).max(MAX_TEXT) });

type Side = 'USER' | 'ARTISAN';
const sideOf = (req: FastifyRequest): Side => (req.authUser.role === 'artisan' ? 'ARTISAN' : 'USER');

// The server and the database are far apart, so every query costs a long
// round trip. Lookups here are batched and run in parallel: any endpoint
// needs at most two rounds of queries before it can answer.

type ConvRow = NonNullable<Awaited<ReturnType<typeof prisma.conversation.findUnique>>>;

const isTerminal = (status: string | null | undefined) =>
  !!status && (TERMINAL_REQUEST_STATUSES as readonly string[]).includes(status);

const isMember = (c: { userId: string; artisanId: string }, req: FastifyRequest) =>
  sideOf(req) === 'USER' ? c.userId === req.authUser.id : c.artisanId === req.authUser.id;

// Status of the request a conversation is linked to, in one query.
const linkedRequestStatus = (conversationId: string) =>
  prisma.serviceRequest
    .findFirst({ where: { conversation: { id: conversationId } }, select: { status: true } })
    .then((sr) => sr?.status ?? null);

const counterpartSelect = { id: true, firstName: true, lastName: true, profileImageUrl: true, phoneNumber: true } as const;

interface StatsRow {
  id: string;
  unreadCount: number;
  lastText: string | null;
  lastImagePath: string | null;
  lastSenderType: 'USER' | 'ARTISAN' | null;
  lastCreatedAt: Date | null;
}

// Unread count + last message for many conversations in one query. Unread =
// messages from the other side newer than the caller's own lastReadAt.
function conversationStats(ids: string[], side: Side): Promise<StatsRow[]> {
  if (!ids.length) return Promise.resolve([]);
  const lastReadColumn = side === 'USER' ? '"userLastReadAt"' : '"artisanLastReadAt"';
  const otherSide: Side = side === 'USER' ? 'ARTISAN' : 'USER';
  return prisma.$queryRawUnsafe<StatsRow[]>(
    `SELECT c.id,
       (SELECT COUNT(*) FROM chat_messages m
         WHERE m."conversationId" = c.id AND m."senderType"::text = $2
           AND (c.${lastReadColumn} IS NULL OR m."createdAt" > c.${lastReadColumn}))::int AS "unreadCount",
       lm.text AS "lastText", lm."imagePath" AS "lastImagePath",
       lm."senderType"::text AS "lastSenderType", lm."createdAt" AS "lastCreatedAt"
     FROM conversations c
     LEFT JOIN LATERAL (
       SELECT m.text, m."imagePath", m."senderType", m."createdAt" FROM chat_messages m
       WHERE m."conversationId" = c.id ORDER BY m."createdAt" DESC LIMIT 1
     ) lm ON TRUE
     WHERE c.id = ANY($1::text[])`,
    ids, otherSide,
  );
}

// Everything the app shows about conversations, for many rows in one round.
async function buildSummaries(rows: ConvRow[], side: Side) {
  if (!rows.length) return [];
  const uniq = (xs: (string | null)[]) => [...new Set(xs.filter((x): x is string => !!x))];
  const [people, categories, requests, stats] = await Promise.all([
    side === 'USER'
      ? prisma.artisan.findMany({ where: { id: { in: uniq(rows.map((r) => r.artisanId)) } }, select: { ...counterpartSelect, isAvailable: true } })
      : prisma.user.findMany({ where: { id: { in: uniq(rows.map((r) => r.userId)) } }, select: counterpartSelect }),
    prisma.category.findMany({ where: { id: { in: uniq(rows.map((r) => r.categoryId)) } }, select: { id: true, name: true, icon: true } }),
    prisma.serviceRequest.findMany({ where: { id: { in: uniq(rows.map((r) => r.serviceRequestId)) } }, select: { id: true, status: true } }),
    conversationStats(rows.map((r) => r.id), side),
  ]);
  const byId = <T extends { id: string }>(xs: T[]) => new Map(xs.map((x) => [x.id, x]));
  const peopleById = byId(people as (typeof people[number] & { isAvailable?: boolean })[]);
  const categoriesById = byId(categories);
  const requestsById = byId(requests);
  const statsById = byId(stats);

  return rows.map((c) => {
    const person = peopleById.get(side === 'USER' ? c.artisanId : c.userId);
    const status = c.serviceRequestId ? requestsById.get(c.serviceRequestId)?.status ?? null : null;
    const s = statsById.get(c.id);
    return {
      id: c.id,
      userId: c.userId,
      artisanId: c.artisanId,
      categoryId: c.categoryId,
      category: categoriesById.get(c.categoryId) ?? null,
      serviceRequestId: c.serviceRequestId,
      requestStatus: status,
      isClosed: isTerminal(status),
      // Only what the chat UI needs about the other person: never email etc.
      counterpart: person
        ? {
            id: person.id, firstName: person.firstName, lastName: person.lastName,
            profileImageUrl: person.profileImageUrl, phoneNumber: person.phoneNumber,
            isOnline: side === 'USER' ? (person as { isAvailable?: boolean }).isAvailable ?? null : null,
          }
        : null,
      lastMessage: s?.lastCreatedAt
        ? { text: s.lastText, hasImage: !!s.lastImagePath, senderType: s.lastSenderType, createdAt: s.lastCreatedAt }
        : null,
      lastMessageAt: c.lastMessageAt,
      unreadCount: s?.unreadCount ?? 0,
      createdAt: c.createdAt,
    };
  });
}

type MessageRow = { id: string; senderType: string; senderId: string; text: string | null; imagePath: string | null; createdAt: Date };

async function serializeMessages(rows: MessageRow[]) {
  const signed = await signChatImageUrls(rows.filter((m) => m.imagePath).map((m) => m.imagePath!));
  return rows.map((m) => ({
    id: m.id,
    senderType: m.senderType,
    senderId: m.senderId,
    text: m.text,
    imageUrl: m.imagePath ? signed.get(m.imagePath) ?? null : null,
    createdAt: m.createdAt,
  }));
}

// Oldest first. With `after`, only newer messages (the poll); otherwise the
// latest 200.
async function fetchMessages(conversationId: string, after: Date | null): Promise<MessageRow[]> {
  if (after) {
    return prisma.chatMessage.findMany({
      where: { conversationId, createdAt: { gt: after } }, orderBy: { createdAt: 'asc' }, take: 200,
    });
  }
  return (await prisma.chatMessage.findMany({
    where: { conversationId }, orderBy: { createdAt: 'desc' }, take: 200,
  })).reverse();
}

// The summary, plus the latest messages when the app asks for them
// (?includeMessages=1), so opening a chat is a single request.
async function respondWithConversation(row: ConvRow, side: Side, includeMessages: boolean) {
  const [[summary], messages] = await Promise.all([
    buildSummaries([row], side),
    includeMessages ? fetchMessages(row.id, null).then(serializeMessages) : Promise.resolve(undefined),
  ]);
  return includeMessages ? { ...summary, messages } : summary;
}

const wantsMessages = (req: FastifyRequest) => (req.query as { includeMessages?: string })?.includeMessages === '1';

// Membership + open/closed for the send routes, in one round.
async function loadForSend(id: string) {
  const [row, status] = await Promise.all([
    prisma.conversation.findUnique({ where: { id } }),
    linkedRequestStatus(id),
  ]);
  return row ? { row, isClosed: isTerminal(status) } : null;
}

// Shared by the text and image send routes.
async function sendMessage(row: ConvRow, req: FastifyRequest, content: { text: string | null; imagePath: string | null }) {
  const side = sideOf(req);
  const recipientSide: Side = side === 'USER' ? 'ARTISAN' : 'USER';
  const recipientLastRead = recipientSide === 'USER' ? row.userLastReadAt : row.artisanLastReadAt;

  const now = new Date();
  const [recipientHadUnread, , created] = await Promise.all([
    // Notify only on the first unread message, not on every one.
    prisma.chatMessage.count({
      where: {
        conversationId: row.id, senderType: side,
        // Runs alongside the insert below, so never count the new message.
        createdAt: { lt: now, ...(recipientLastRead ? { gt: recipientLastRead } : {}) },
      },
    }).then((n) => n > 0),
    prisma.conversation.update({
      where: { id: row.id },
      data: { lastMessageAt: now, ...(side === 'USER' ? { userLastReadAt: now } : { artisanLastReadAt: now }) },
    }),
    prisma.chatMessage.create({
      data: { conversationId: row.id, senderType: side, senderId: req.authUser.id, ...content, createdAt: now },
    }),
  ]);

  if (!recipientHadUnread) {
    // Not awaited: the sender shouldn't wait on the notification, and a
    // failed notification must never fail the send itself.
    const senderName = side === 'USER'
      ? prisma.user.findUnique({ where: { id: row.userId }, select: { firstName: true } })
      : prisma.artisan.findUnique({ where: { id: row.artisanId }, select: { firstName: true } });
    void senderName
      .then((sender) => prisma.notification.create({
        data: {
          recipientId: recipientSide === 'USER' ? row.userId : row.artisanId,
          recipientType: recipientSide,
          title: `New message from ${sender?.firstName ?? 'someone'}`,
          body: content.text ? content.text.slice(0, 120) : 'Sent a photo',
          data: { type: 'CHAT_MESSAGE', conversationId: row.id },
        },
      }))
      .catch((e) => req.log.error(e, 'chat notification failed'));
  }

  return (await serializeMessages([created]))[0];
}

// Links the user's open, not-yet-linked conversation with this artisan +
// category to a newly created service request. Best-effort: called from
// POST /service-requests, which must not fail because of chat.
export async function linkConversationToRequest(
  sr: { id: string; userId: string; artisanId: string; categoryId: string },
) {
  const open = await prisma.conversation.findFirst({
    where: { userId: sr.userId, artisanId: sr.artisanId, categoryId: sr.categoryId, serviceRequestId: null },
    orderBy: { createdAt: 'desc' },
  });
  if (open) await prisma.conversation.update({ where: { id: open.id }, data: { serviceRequestId: sr.id } });
}

const conversationsRoutes: FastifyPluginAsync = async (app) => {

  // ── POST / — user: open (find or create) the chat with a matched artisan.
  app.post('/', { preHandler: requireUser }, async (req, reply) => {
    const parsed = openSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send(fail('VALIDATION_ERROR', 'artisanId and categoryId are required.', parsed.error.flatten().fieldErrors));
    }
    const { artisanId, categoryId } = parsed.data;
    const [artisan, existing] = await Promise.all([
      prisma.artisan.findUnique({ where: { id: artisanId }, select: { deletedAt: true } }),
      // An open one is either not yet linked to a request, or linked to one
      // that is still in progress.
      prisma.conversation.findFirst({
        where: {
          userId: req.authUser.id, artisanId, categoryId,
          OR: [
            { serviceRequestId: null },
            { serviceRequest: { status: { notIn: [...TERMINAL_REQUEST_STATUSES] } } },
          ],
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);
    if (!artisan || artisan.deletedAt) return reply.status(404).send(fail('NOT_FOUND', 'Artisan not found.'));
    // No chat yet, but a request to this artisan may already be in progress:
    // link the new chat to it so both sides end up in the same conversation.
    const activeRequest = existing ? null : await prisma.serviceRequest.findFirst({
      where: {
        userId: req.authUser.id, artisanId, categoryId, deletedAt: null,
        status: { notIn: [...TERMINAL_REQUEST_STATUSES] }, conversation: null,
      },
      orderBy: { createdAt: 'desc' },
    });
    const conversation = existing ?? await prisma.conversation.create({
      data: { userId: req.authUser.id, artisanId, categoryId, serviceRequestId: activeRequest?.id ?? null },
    });
    return reply.status(existing ? 200 : 201).send(ok(await respondWithConversation(conversation, 'USER', wantsMessages(req))));
  });

  // ── POST /by-request — either side: the conversation linked to a service
  // request. Creates (and links) one while the request is still in progress,
  // so the artisan can start a chat from an accepted job; for a finished
  // request it only returns an existing one (404 NO_CONVERSATION otherwise).
  app.post('/by-request', { preHandler: requireUserOrArtisan }, async (req, reply) => {
    const parsed = z.object({ serviceRequestId: z.string().uuid() }).safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(fail('VALIDATION_ERROR', 'serviceRequestId is required.'));
    const [sr, linked] = await Promise.all([
      prisma.serviceRequest.findUnique({ where: { id: parsed.data.serviceRequestId } }),
      prisma.conversation.findUnique({ where: { serviceRequestId: parsed.data.serviceRequestId } }),
    ]);
    if (!sr || sr.deletedAt || !sr.artisanId) return reply.status(404).send(fail('NOT_FOUND', 'Request not found.'));
    const side = sideOf(req);
    const mine = side === 'USER' ? sr.userId === req.authUser.id : sr.artisanId === req.authUser.id;
    if (!mine) return reply.status(403).send(fail('FORBIDDEN', 'Not your request.'));

    let conversation = linked;
    if (!conversation) {
      if ((TERMINAL_REQUEST_STATUSES as readonly string[]).includes(sr.status)) {
        return reply.status(404).send(fail('NO_CONVERSATION', 'No messages were exchanged for this request.'));
      }
      conversation = await prisma.conversation.create({
        data: { userId: sr.userId, artisanId: sr.artisanId, categoryId: sr.categoryId, serviceRequestId: sr.id },
      });
    }
    return reply.send(ok(await respondWithConversation(conversation, side, wantsMessages(req))));
  });

  // ── GET / — the caller's conversations, newest activity first. Empty
  // conversations (opened, nothing sent) are left out, except when asking
  // for the one linked to a specific request.
  app.get<{ Querystring: { serviceRequestId?: string } }>('/', { preHandler: requireUserOrArtisan }, async (req, reply) => {
    const side = sideOf(req);
    const { serviceRequestId } = req.query;
    const rows = await prisma.conversation.findMany({
      where: {
        ...(side === 'USER' ? { userId: req.authUser.id } : { artisanId: req.authUser.id }),
        ...(serviceRequestId ? { serviceRequestId } : { lastMessageAt: { not: null } }),
      },
      orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
      take: 100,
    });
    return reply.send(ok(await buildSummaries(rows, side)));
  });

  // ── GET /:id — one conversation's summary (?includeMessages=1 adds the
  // latest messages).
  app.get<{ Params: { id: string } }>('/:id', { preHandler: requireUserOrArtisan }, async (req, reply) => {
    const c = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!c) return reply.status(404).send(fail('NOT_FOUND', 'Conversation not found.'));
    if (!isMember(c, req)) return reply.status(403).send(fail('FORBIDDEN', 'Not your conversation.'));
    return reply.send(ok(await respondWithConversation(c, sideOf(req), wantsMessages(req))));
  });

  // ── GET /:id/messages — oldest first. ?after=<ISO time> returns only newer
  // messages (the poll); without it, the latest 200.
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>(
    '/:id/messages', { preHandler: requireUserOrArtisan }, async (req, reply) => {
      const after = req.query.after ? new Date(req.query.after) : null;
      if (after && Number.isNaN(after.getTime())) {
        return reply.status(400).send(fail('VALIDATION_ERROR', '`after` must be an ISO date.'));
      }
      // One round: the messages are fetched alongside the membership check
      // and only returned if it passes.
      const [c, status, rows] = await Promise.all([
        prisma.conversation.findUnique({ where: { id: req.params.id }, select: { userId: true, artisanId: true } }),
        linkedRequestStatus(req.params.id),
        fetchMessages(req.params.id, after),
      ]);
      if (!c) return reply.status(404).send(fail('NOT_FOUND', 'Conversation not found.'));
      if (!isMember(c, req)) return reply.status(403).send(fail('FORBIDDEN', 'Not your conversation.'));
      return reply.send(ok(await serializeMessages(rows), { isClosed: isTerminal(status) }));
    },
  );

  // ── POST /:id/messages — send text.
  app.post<{ Params: { id: string } }>('/:id/messages', { preHandler: requireUserOrArtisan }, async (req, reply) => {
    const parsed = textSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send(fail('VALIDATION_ERROR', `Message must be 1-${MAX_TEXT} characters.`));
    }
    const loaded = await loadForSend(req.params.id);
    if (!loaded) return reply.status(404).send(fail('NOT_FOUND', 'Conversation not found.'));
    if (!isMember(loaded.row, req)) return reply.status(403).send(fail('FORBIDDEN', 'Not your conversation.'));
    if (loaded.isClosed) return reply.status(409).send(fail('CONVERSATION_CLOSED', 'This conversation has ended.'));

    const message = await sendMessage(loaded.row, req, { text: parsed.data.text, imagePath: null });
    return reply.status(201).send(ok(message));
  });

  // ── POST /:id/messages/image — multipart: one image (`file`), optional
  // `text` caption. jpg/png/webp, 5MB (the multipart limit in server.ts).
  app.post<{ Params: { id: string } }>('/:id/messages/image', { preHandler: requireUserOrArtisan }, async (req, reply) => {
    const loaded = await loadForSend(req.params.id);
    if (!loaded) return reply.status(404).send(fail('NOT_FOUND', 'Conversation not found.'));
    if (!isMember(loaded.row, req)) return reply.status(403).send(fail('FORBIDDEN', 'Not your conversation.'));
    if (loaded.isClosed) return reply.status(409).send(fail('CONVERSATION_CLOSED', 'This conversation has ended.'));
    const c = loaded.row;

    let imagePath: string | null = null;
    let caption: string | null = null;
    for await (const part of req.parts()) {
      if (part.type === 'field' && part.fieldname === 'text') {
        const value = String(part.value ?? '').trim();
        caption = value ? value.slice(0, MAX_TEXT) : null;
      } else if (part.type === 'file') {
        if (imagePath) { await part.toBuffer(); continue; } // one image per message
        if (!CHAT_IMAGE_TYPES.has(part.mimetype)) {
          return reply.status(400).send(fail('INVALID_FILE_TYPE', 'Only JPG, PNG or WEBP images can be sent.'));
        }
        const buffer = await part.toBuffer();
        if (part.file.truncated) {
          return reply.status(400).send(fail('FILE_TOO_LARGE', 'Images must be 5MB or smaller.'));
        }
        try {
          imagePath = await uploadChatImage({ buffer, contentType: part.mimetype, conversationId: c.id });
        } catch (e) {
          req.log.error(e, 'chat image upload failed');
          return reply.status(502).send(fail('UPLOAD_FAILED', 'Could not upload the image. Please try again.'));
        }
      }
    }
    if (!imagePath) return reply.status(400).send(fail('VALIDATION_ERROR', 'No image uploaded.'));

    const message = await sendMessage(c, req, { text: caption, imagePath });
    return reply.status(201).send(ok(message));
  });

  // ── POST /:id/read — mark everything up to now as read for the caller.
  app.post<{ Params: { id: string } }>('/:id/read', { preHandler: requireUserOrArtisan }, async (req, reply) => {
    const now = new Date();
    const isUser = sideOf(req) === 'USER';
    // One query: only updates if the caller is in this conversation.
    const { count } = await prisma.conversation.updateMany({
      where: { id: req.params.id, ...(isUser ? { userId: req.authUser.id } : { artisanId: req.authUser.id }) },
      data: isUser ? { userLastReadAt: now } : { artisanLastReadAt: now },
    });
    if (count === 0) return reply.status(404).send(fail('NOT_FOUND', 'Conversation not found.'));
    return reply.send(ok({ readAt: now }));
  });
};

export default conversationsRoutes;
