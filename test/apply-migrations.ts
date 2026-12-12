import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Runs before each test file. applyD1Migrations records what it applied and
// skips it next time, so every test file starts from the migrated schema.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
