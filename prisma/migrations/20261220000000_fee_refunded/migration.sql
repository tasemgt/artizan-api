-- Admins can refund a charged fee (dispute resolution).
ALTER TYPE "FeeStatus" ADD VALUE IF NOT EXISTS 'REFUNDED';
