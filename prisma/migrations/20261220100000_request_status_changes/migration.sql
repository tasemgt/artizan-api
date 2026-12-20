-- Admins can set a service request's status by hand; each change is logged.
CREATE TABLE "request_status_changes" (
    "id" TEXT NOT NULL,
    "serviceRequestId" TEXT NOT NULL,
    "fromStatus" "RequestStatus" NOT NULL,
    "toStatus" "RequestStatus" NOT NULL,
    "note" TEXT NOT NULL,
    "adminId" TEXT NOT NULL,
    "adminName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "request_status_changes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "request_status_changes_serviceRequestId_idx" ON "request_status_changes"("serviceRequestId");
ALTER TABLE "request_status_changes" ADD CONSTRAINT "request_status_changes_serviceRequestId_fkey"
    FOREIGN KEY ("serviceRequestId") REFERENCES "service_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
