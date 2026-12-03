import 'dotenv/config';
import { defineConfig } from 'prisma/config';

/**
 * Prisma CLI (migrate / db push) needs a direct Postgres session.
 * Neon’s `-pooler` URL runs through PgBouncer in transaction mode, which
 * breaks session advisory locks and surfaces as P1002 on migrate deploy.
 * Prefer DIRECT_URL (or DATABASE_URL_UNPOOLED); fall back to DATABASE_URL for local Postgres.
 */
const datasourceUrl =
  process.env.DIRECT_URL ??
  process.env.DATABASE_URL_UNPOOLED ??
  process.env.DATABASE_URL;

if (!datasourceUrl) {
  throw new Error(
    'Set DIRECT_URL (Neon direct / unpooled) or DATABASE_URL for Prisma migrations.',
  );
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations', seed: 'tsx prisma/seed.ts' },
  datasource: { url: datasourceUrl },
});
