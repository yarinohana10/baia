-- Hosted payment page (Grow via Make): keep the payment link's process token and URL on the attempt.
ALTER TABLE "payment_attempts" ADD COLUMN "providerToken" TEXT;
ALTER TABLE "payment_attempts" ADD COLUMN "checkoutUrl" TEXT;
ALTER TABLE "payment_attempts" ADD COLUMN "installments" INTEGER;
CREATE INDEX "payment_attempts_providerRef_idx" ON "payment_attempts"("providerRef");
