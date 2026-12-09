import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";

// vitest.config.ts binds FEEDBACK_MIGRATIONS in tests only, so the Worker's Env does not name it.
const { FEEDBACK_MIGRATIONS } = env as typeof env & { FEEDBACK_MIGRATIONS: D1Migration[] };
await applyD1Migrations(env.FEEDBACK, FEEDBACK_MIGRATIONS);
