-- Chat: conversations (user + artisan + category, optionally linked to a
-- service request) replace the old per-request chat_messages shape, which
-- had FKs from senderId to BOTH users and artisans and so could never be
-- inserted into. chat_messages was empty when this ran.

-- DropForeignKey
ALTER TABLE "chat_messages" DROP CONSTRAINT "chat_messages_serviceRequestId_fkey";

-- DropForeignKey
ALTER TABLE "chat_messages" DROP CONSTRAINT "chat_user_fk";

-- DropForeignKey
ALTER TABLE "chat_messages" DROP CONSTRAINT "chat_artisan_fk";

-- AlterTable
ALTER TABLE "chat_messages" DROP COLUMN "message",
DROP COLUMN "sentAt",
DROP COLUMN "serviceRequestId",
ADD COLUMN     "conversationId" TEXT NOT NULL,
ADD COLUMN     "imagePath" TEXT,
ADD COLUMN     "text" TEXT;

-- CreateTable
CREATE TABLE "conversations" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "artisanId" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "serviceRequestId" TEXT,
    "lastMessageAt" TIMESTAMP(3),
    "userLastReadAt" TIMESTAMP(3),
    "artisanLastReadAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "conversations_serviceRequestId_key" ON "conversations"("serviceRequestId");

-- CreateIndex
CREATE INDEX "conversations_userId_idx" ON "conversations"("userId");

-- CreateIndex
CREATE INDEX "conversations_artisanId_idx" ON "conversations"("artisanId");

-- CreateIndex
CREATE INDEX "chat_messages_conversationId_createdAt_idx" ON "chat_messages"("conversationId", "createdAt");

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_artisanId_fkey" FOREIGN KEY ("artisanId") REFERENCES "artisans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_serviceRequestId_fkey" FOREIGN KEY ("serviceRequestId") REFERENCES "service_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

