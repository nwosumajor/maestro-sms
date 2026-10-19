// =============================================================================
// The API boots — every provider in the real module graph can be constructed
// =============================================================================
// Unit and e2e specs build their services by HAND, so none of them asks Nest to
// resolve a single injection. A provider whose dependency its module does not
// supply therefore passes every test in this repo and stops the API booting —
// found live in finance 6c: `PaymentEvidenceService` needed STORAGE_PROVIDER,
// FeesModule did not bind it, 7,200 tests were green, and the container answered
// 500 to everything. (The mobile-money cycle in CLAUDE.md was the same class.)
//
// This compiles the REAL AppModule. `compile()` instantiates every provider and
// resolves every token, but runs no lifecycle hooks, so it needs no database,
// no Redis and no network — only the env the boot-time checks fail closed on.
// =============================================================================
import { randomBytes } from "node:crypto";

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "the-api-boots-secret-0123456789abcdef";
process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || randomBytes(32).toString("base64");

import { Test } from "@nestjs/testing";
import { AppModule } from "../../src/app.module";

describe("the API's module graph", () => {
  it("resolves every provider's dependencies — what `nest start` would refuse to", async () => {
    const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await app.close();
  }, 120_000);
});
