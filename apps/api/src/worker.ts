// =============================================================================
// The privileged worker — every queue, every sweep, and the API's privileged
// operations. No HTTP listener; private network only.
// =============================================================================
// SECURITY: this is the ONLY long-lived process that holds the RLS-bypassing
// credential (DATABASE_MIGRATE_URL / DATABASE_RETENTION_URL). The internet-
// facing API does not; it sends `@RunsPrivileged` work here by name
// (common/privileged-ops). Golden Rule #4.
//
// Fails CLOSED at boot: a worker without the credential would answer every
// privileged operation with "not configured" and run every sweep as a no-op —
// a silent outage of retention, dunning and settlement. Exit instead, so the
// deploy fails where somebody looks.
// =============================================================================

import "reflect-metadata";
import * as Sentry from "@sentry/node";
import { NestFactory } from "@nestjs/core";
import { Logger as PinoLogger } from "nestjs-pino";
import { sentryOptions } from "./observability/sentry-options";
import { assertStorageProviderConfigured } from "./documents/storage-provider.config";
import { assertCdnConfigured } from "./documents/cdn-signer";
import { assertFieldCryptoConfigured } from "./foundation/field-crypto";
import { assertAuthSecretUsable } from "./auth/secrets";
import { assertPublicWebUrlConfigured } from "./common/public-url";
import { assertEmailSenderConfigured } from "./notifications/email.service";
import { holdsPrivilegedCredential, privilegedOp, privilegedOpNames } from "./common/privileged-ops/runs-privileged";
import { AppModule } from "./app.module";

async function bootstrap(): Promise<void> {
  if (process.env.SENTRY_DSN) Sentry.init(sentryOptions());
  if (!holdsPrivilegedCredential()) {
    console.error("[worker] FATAL: no DATABASE_MIGRATE_URL / DATABASE_RETENTION_URL — the worker is the one process that holds the privileged credential. Refusing to start.");
    process.exit(1);
  }
  // The same boot checks as the API: the worker sends email, signs storage
  // URLs and decrypts fields too, and a mis-set value is as unrecoverable here.
  assertStorageProviderConfigured();
  assertFieldCryptoConfigured();
  assertAuthSecretUsable();
  assertPublicWebUrlConfigured();
  assertEmailSenderConfigured();
  assertCdnConfigured();

  const app = await NestFactory.createApplicationContext(AppModule, { bufferLogs: true });
  app.useLogger(app.get(PinoLogger));
  app.enableShutdownHooks();
  // Every operation the API may send must resolve HERE. One that does not would
  // fail only when somebody pressed its button; fail the deploy instead.
  const unresolved = privilegedOpNames().filter((name) => {
    try {
      return !app.get(privilegedOp(name)!.target as never, { strict: false });
    } catch {
      return true;
    }
  });
  if (unresolved.length) {
    app.get(PinoLogger).error(`[worker] FATAL: privileged operations with no provider here: ${unresolved.join(", ")}`);
    process.exit(1);
  }
  app.get(PinoLogger).log(`Privileged worker up: every queue, and ${privilegedOpNames().length} privileged operations.`);
}

void bootstrap().catch((err: unknown) => {
  console.error("[worker] FATAL:", err);
  process.exit(1);
});
