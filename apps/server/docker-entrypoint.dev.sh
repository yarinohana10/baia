#!/bin/sh
set -e

echo "==> Generating Prisma client for container platform..."
npx prisma generate

echo "==> Pushing schema to database..."
npx prisma db push --skip-generate
# db push does not run raw migrations: create the order number sequence (idempotent).
echo 'CREATE SEQUENCE IF NOT EXISTS "order_number_seq" AS BIGINT START WITH 1 INCREMENT BY 1 MINVALUE 1 NO CYCLE;' | npx prisma db execute --stdin --schema prisma/schema.prisma

echo "==> Seeding database (idempotent)..."
pnpm run prisma:seed

echo "==> Starting NestJS in debug mode..."
exec pnpm run dev:debug
