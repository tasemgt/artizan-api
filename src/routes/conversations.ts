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

const conversationInclude = {
  user: true,
  artisan: true,
  category: { select: { id: true, name: true, icon: true } },
  serviceRequest: { select: { id: true, status: true } },
} as const;

type LoadedConversation = NonNullable<Awaited<ReturnType<typeof loadConversation>>>;

function loadConversation(id: string) {
  return prisma.conversation.findUnique({ where: { id }, include: conversationInclude });
}

const isClosed = (c: { serviceRequest: { status: string } | null }) =>
  !!c.serviceRequest && (TERMINAL_REQUEST_STATUSES as readonly string[]).includes(c.serviceRequest.status);

const isMember = (c: { userId: string; artisanId: string }, req: FastifyRequest) =>
  sideOf(req) === 'USER' ? c.userId === req.authUser.id : c.artisanId === req.authUser.id;

// Only what the chat UI needs about the other person: never email etc.
function counterpartOf(c: LoadedConversation, side: Side) {
  if (side === 'USER') {
    const a = c.artisan;
    return {
      id: a.id, firstName: a.firstName, lastName: a.lastName,
      profileImageUrl: a.profileImageUrl, phoneNumber: a.phoneNumber,
      isOnline: a.isAvailable,
    };
  }
  const u = c.user;
  return {
    id: u.id, firstName: u.firstName, lastName: u.lastName,
    profileImageUrl: u.profileImageUrl, phoneNumber: u.phoneNumber,
    isOnline: null,
  };
}

function unreadWhere(c: { id: string; userLastReadAt: Date | null; artisanLastReadAt: Date | null }, side: Side) {
  const lastRead = side === 'USER' ? c.userLastReadAt : c.artisanLastReadAt;
  return {
    conversationId: c.id,
    senderType: side === 'USER' ? ('ARTISAN' as const) : ('USER' as const),
    ...(lastRead ? { createdAt: { gt: lastRead } } : {}),
  };
}

async function summarize(c: LoadedConversation, side: Side) {
  const [unreadCount, last] = await Promise.all([
    prisma.chatMessage.count({ where: unreadWhere(c, side) }),
    prisma.chatMessage.findFirst({ where: { conversationId: c.id }, orderBy: { createdAt: 'desc' } }),
  ]);
  return {
    id: c.id,
    userId: c.userId,
    artisanId: c.artisanId,
    categoryId: c.categoryId,
    category: c.category,
    serviceRequestId: c.serviceRequestId,
    requestStatus: c.serviceRequest?.status ?? null,
    isClosed: isClosed(c),
    counterpart: counterpartOf(c, side),
    lastMessage: last
      ? { text: last.text, hasImage: !!last.imagePath, senderType: last.senderType, createdAt: last.createdAt }
      : null,
    lastMessageAt: c.lastMessageAt,
    unreadCount,
    createdAt: c.createdAt,
  };
}

async function serializeMessages(rows: { id: string; senderType: string; senderId: string; text: string | null; imagePath: string | null; createdAt: Date }[]) {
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

// Shared by the text and image send routes.
async function sendMessage(
  c: LoadedConversation, req: FastifyRequest, content: { text: string | null; imagePath: string | null },
) {
  const side = sideOf(req);
  const recipientSide: Side = side === 'USER' ? 'ARTISAN' : 'USER';

  // Notify only on the first unread message, not on every one.
  const recipientHadUnread = (await prisma.chatMessage.count({ where: unreadWhere(c, recipientSide) })) > 0;

  const now = new Date();
  const message = await prisma.$transaction(async (tx) => {
    const created = await tx.chatMessage.create({
      data: { conversationId: c.id, senderType: side, senderId: req.authUser.id, ...content, createdAt: now },
    });
    await tx.conversation.update({
      where: { id: c.id },
      data: { lastMessageAt: now, ...(side === 'USER' ? { userLastReadAt: now } : { artisanLastReadAt: now }) },
    });
    return created;
  });

  if (!recipientHadUnread) {
    const sender = side === 'USER' ? c.user : c.artisan;
    const preview = content.text ? content.text.slice(0, 120) : 'Sent a photo';
    try {
      await prisma.notification.create({
        data: {
          recipientId: recipientSide === 'USER' ? c.userId : c.artisanId,
          recipientType: recipientSide,
          title: `New message from ${sender.firstName}`,
          body: preview,
          data: { type: 'CHAT_MESSAGE', conversationId: c.id },
        },
      });
    } catch (e) {
      // A failed notification must never fail the send itself.
      req.log.error(e, 'chat notification failed');
    }
  }

  return (await serializeMessages([message]))[0];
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
    const artisan = await prisma.artisan.findUnique({ where: { id: artisanId } });
    if (!artisan || artisan.deletedAt) return reply.status(404).send(fail('NOT_FOUND', 'Artisan not found.'));

    // An open one is either not yet linked to a request, or linked to one
    // that is still in progress.
    const existing = await prisma.conversation.findFirst({
      where: {
        userId: req.authUser.id, artisanId, categoryId,
        OR: [
          { serviceRequestId: null },
          { serviceRequest: { status: { notIn: [...TERMINAL_REQUEST_STATUSES] } } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      include: conversationInclude,
    });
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
      include: conversationInclude,
    });
    return reply.status(existing ? 200 : 201).send(ok(await summarize(conversation, 'USER')));
  });

  // ── POST /by-request — either side: the conversation linked to a service
  // request. Creates (and links) one while the request is still in progress,
  // so the artisan can start a chat from an accepted job; for a finished
  // request it only returns an existing one (404 NO_CONVERSATION otherwise).
  app.post('/by-request', { preHandler: requireUserOrArtisan }, async (req, reply) => {
    const parsed = z.object({ serviceRequestId: z.string().uuid() }).safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(fail('VALIDATION_ERROR', 'serviceRequestId is required.'));
    const sr = await prisma.serviceRequest.findUnique({ where: { id: parsed.data.serviceRequestId } });
    if (!sr || sr.deletedAt || !sr.artisanId) return reply.status(404).send(fail('NOT_FOUND', 'Request not found.'));
    const side = sideOf(req);
    const mine = side === 'USER' ? sr.userId === req.authUser.id : sr.artisanId === req.authUser.id;
    if (!mine) return reply.status(403).send(fail('FORBIDDEN', 'Not your request.'));

    let conversation = await prisma.conversation.findUnique({
      where: { serviceRequestId: sr.id }, include: conversationInclude,
    });
    if (!conversation) {
      if ((TERMINAL_REQUEST_STATUSES as readonly string[]).includes(sr.status)) {
        return reply.status(404).send(fail('NO_CONVERSATION', 'No messages were exchanged for this request.'));
      }
      conversation = await prisma.conversation.create({
        data: { userId: sr.userId, artisanId: sr.artisanId, categoryId: sr.categoryId, serviceRequestId: sr.id },
        include: conversationInclude,
      });
    }
    return reply.send(ok(await summarize(conversation, side)));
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
      include: conversationInclude,
    });
    return reply.send(ok(await Promise.all(rows.map((c) => summarize(c, side)))));
  });

  // ── GET /:id — one conversation's summary.
  app.get<{ Params: { id: string } }>('/:id', { preHandler: requireUserOrArtisan }, async (req, reply) => {
    const c = await loadConversation(req.params.id);
    if (!c) return reply.status(404).send(fail('NOT_FOUND', 'Conversation not found.'));
    if (!isMember(c, req)) return reply.status(403).send(fail('FORBIDDEN', 'Not your conversation.'));
    return reply.send(ok(await summarize(c, sideOf(req))));
  });

  // ── GET /:id/messages — oldest first. ?after=<ISO time> returns only newer
  // messages (the poll); without it, the latest 200.
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>(
    '/:id/messages', { preHandler: requireUserOrArtisan }, async (req, reply) => {
      const c = await loadConversation(req.params.id);
      if (!c) return reply.status(404).send(fail('NOT_FOUND', 'Conversation not found.'));
      if (!isMember(c, req)) return reply.status(403).send(fail('FORBIDDEN', 'Not your conversation.'));

      const after = req.query.after ? new Date(req.query.after) : null;
      if (after && Number.isNaN(after.getTime())) {
        return reply.status(400).send(fail('VALIDATION_ERROR', '`after` must be an ISO date.'));
      }
      const rows = after
        ? await prisma.chatMessage.findMany({
            where: { conversationId: c.id, createdAt: { gt: after } }, orderBy: { createdAt: 'asc' }, take: 200,
          })
        : (await prisma.chatMessage.findMany({
            where: { conversationId: c.id }, orderBy: { createdAt: 'desc' }, take: 200,
          })).reverse();
      return reply.send(ok(await serializeMessages(rows), { isClosed: isClosed(c) }));
    },
  );

  // ── POST /:id/messages — send text.
  app.post<{ Params: { id: string } }>('/:id/messages', { preHandler: requireUserOrArtisan }, async (req, reply) => {
    const parsed = textSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send(fail('VALIDATION_ERROR', `Message must be 1-${MAX_TEXT} characters.`));
    }
    const c = await loadConversation(req.params.id);
    if (!c) return reply.status(404).send(fail('NOT_FOUND', 'Conversation not found.'));
    if (!isMember(c, req)) return reply.status(403).send(fail('FORBIDDEN', 'Not your conversation.'));
    if (isClosed(c)) return reply.status(409).send(fail('CONVERSATION_CLOSED', 'This conversation has ended.'));

    const message = await sendMessage(c, req, { text: parsed.data.text, imagePath: null });
    return reply.status(201).send(ok(message));
  });

  // ── POST /:id/messages/image — multipart: one image (`file`), optional
  // `text` caption. jpg/png/webp, 5MB (the multipart limit in server.ts).
  app.post<{ Params: { id: string } }>('/:id/messages/image', { preHandler: requireUserOrArtisan }, async (req, reply) => {
    const c = await loadConversation(req.params.id);
    if (!c) return reply.status(404).send(fail('NOT_FOUND', 'Conversation not found.'));
    if (!isMember(c, req)) return reply.status(403).send(fail('FORBIDDEN', 'Not your conversation.'));
    if (isClosed(c)) return reply.status(409).send(fail('CONVERSATION_CLOSED', 'This conversation has ended.'));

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
    const c = await prisma.conversation.findUnique({ where: { id: req.params.id } });
    if (!c) return reply.status(404).send(fail('NOT_FOUND', 'Conversation not found.'));
    if (!isMember(c, req)) return reply.status(403).send(fail('FORBIDDEN', 'Not your conversation.'));
    const now = new Date();
    await prisma.conversation.update({
      where: { id: c.id },
      data: sideOf(req) === 'USER' ? { userLastReadAt: now } : { artisanLastReadAt: now },
    });
    return reply.send(ok({ readAt: now }));
  });
};

export default conversationsRoutes;
