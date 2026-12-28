import { execSync } from 'child_process';
import { join } from 'path';
import { testDatabaseUrl } from './test-db-url';

/** Creates the test database / syncs it to prisma/schema.prisma. Each suite truncates its own tables. */
export default function globalSetup() {
  const url = testDatabaseUrl();
  execSync('npx prisma db push --skip-generate', {
    cwd: join(__dirname, '../..'),
    env: { ...process.env, DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
    stdio: 'pipe',
  });
  // `db push` only syncs the schema; objects created by raw migrations (the order number sequence) are added here.
  execSync('npx prisma db execute --stdin --schema prisma/schema.prisma', {
    cwd: join(__dirname, '../..'),
    env: { ...process.env, DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
    input: 'CREATE SEQUENCE IF NOT EXISTS "order_number_seq" AS BIGINT START WITH 1 INCREMENT BY 1 MINVALUE 1 NO CYCLE;',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}
