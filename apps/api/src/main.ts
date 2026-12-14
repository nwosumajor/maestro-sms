import "reflect-metadata";
import { envOr } from "./common/env";
import type { Server as HttpServer } from "node:http";
import * as Sentry from "@sentry/node";
import { sentryOptions } from "./observability/sentry-options";
import { assertStorageProviderConfigured } from "./documents/storage-provider.config";
import { assertCdnConfigured } from "./documents/cdn-signer";
import { prisma } from "@sms/db";
import { assertApiKeyMatchesDatabase } from "./foundation/key-check.boot";
import { assertFieldCryptoConfigured } from "./foundation/field-crypto";
import { assertAuthSecretUsable } from "./auth/secrets";
import { assertPublicWebUrlConfigured } from "./common/public-url";
import { assertEmailSenderConfigured } from "./notifications/email.service";
import { HttpAdapterHost, NestFactory } from "@nestjs/core";
import { Logger as PinoLogger } from "nestjs-pino";
import { AppModule } from "./app.module";
import { GameSocketGateway } from "./game-socket/game-socket.gateway";
import { MalformedIdFilter } from "./common/malformed-id.filter";
import { ExpressAdapter, type NestExpressApplication } from "@nestjs/platform-express";
import { flatQuery } from "./common/flat-query";
import { BullModule } from "@nestjs/bullmq";
import { holdsPrivilegedCredential } from "./common/privileged-ops/runs-privileged";
import { DormantWorker } from "./common/privileged-ops/dormant-worker";

async function bootstrap() {
  // Error tracking: only active when a DSN is configured (no-op otherwise). The
  // ErrorLoggingInterceptor captures 5xx with request/tenant context.
  if (process.env.SENTRY_DSN) {
    // The options live in observability/sentry-options.ts so the test can
    // exercise the SAME object. On defaults this sent request bodies, headers
    // and cookies to a third party — a child's medical record among them.
    Sentry.init(sentryOptions());
  }

  // rawBody: true preserves the exact bytes so the Paystack webhook HMAC
  // signature can be verified (re-serialising JSON would not match). bufferLogs so
  // early framework logs flush through pino once the logger is resolved.
  // Fail on an unrecognised STORAGE_PROVIDER before anything is served. An
  // unknown value used to select the local stub silently, which works in testing
  // and loses every upload at the next redeploy.
  assertStorageProviderConfigured();
  // And that the field-encryption key actually works. A mis-set key used to
  // disable encryption silently; in production that is medical data written in
  // the clear, which no later fix undoes.
  assertFieldCryptoConfigured();
  // And that the key signing every session is not one anybody can read off the
  // example file.
  assertAuthSecretUsable();
  // And that we know our own address: twelve callback and link builders used to
  // guess localhost, where every symptom appears somewhere we cannot see.
  assertPublicWebUrlConfigured();
  // And that outbound email has a sender on a domain we actually own. Same
  // reason as its four siblings: the symptom is that other people stop
  // receiving things, which nothing on this side can see.
  assertEmailSenderConfigured();
  // And that the recordings CDN is either fully configured or not at all: half
  // of it signs URLs CloudFront rejects, so every recording breaks in silence.
  assertCdnConfigured();

  // Query strings parse FLAT — a parameter is a string, never an object a
  // handler could pass to Prisma as a filter (see common/flat-query.ts, F35).
  // Set on the adapter BEFORE create, so no middleware is mounted under the
  // default parser first.
  // THE API DOES NOT RUN QUEUE WORKERS when it does not hold the privileged
  // credential — the worker process does (src/worker.ts). Set BEFORE the module
  // graph is built, so no worker ever starts polling, not even for a moment at
  // boot: a sweep picked up here would meet a null privileged client. A process
  // that DOES hold it (a single-process dev run) keeps the old behaviour.
  if (!holdsPrivilegedCredential()) BullModule.workerClass = DormantWorker;

  const adapter = new ExpressAdapter();
  adapter.set("query parser", flatQuery);
  const app = await NestFactory.create<NestExpressApplication>(AppModule, adapter, { rawBody: true, bufferLogs: true });
  // JSON body ceiling. Express's default is 100 KB, and nothing raised it — so
  // the logo upload (a base64 image, promised up to 1 MB) refused anything over
  // ~75 KB with "request entity too large", and a bulk import's rows past a few
  // hundred met the same wall. 2 MB covers a 1 MB image after base64 (~1.37 MB)
  // and a 2,000-row import, and stays bounded. Keeps `rawBody` for the webhook
  // HMAC (useBodyParser honours the create-time rawBody option).
  app.useBodyParser("json", { limit: "2mb" });
  const logger = app.get(PinoLogger);
  app.useLogger(logger); // route ALL Nest logs through pino (structured)
  app.enableShutdownHooks(); // so the game socket gateway tears down cleanly

  // IS THIS THE KEY THE DATABASE WAS ENCRYPTED WITH? A different key is a
  // perfectly well-formed one, so the check above cannot see it. Before the
  // port opens, so a wrong key is a failed deploy and never a served request.
  await assertApiKeyMatchesDatabase(prisma, logger);

  // CORS for the Next.js web app (credentials carry the Auth.js session cookie).
  app.enableCors({
    origin: envOr("WEB_ORIGIN", "http://localhost:3000"),
    credentials: true,
  });
  // NOTE: validation is done per-route with Zod (ZodValidationPipe), so we do
  // NOT install a global class-validator ValidationPipe.

  // An unparseable id in the path reaches Prisma and 500s. This turns exactly
  // that case into the 404 the caller would get for a well-formed id that does
  // not exist; every other Prisma error keeps its behaviour. Needs the http
  // adapter, so it is registered after create().
  app.useGlobalFilters(new MalformedIdFilter(app.get(HttpAdapterHost).httpAdapter));

  const port = Number(envOr("API_PORT", "3001"));
  await app.listen(port);

  // Attach the live game WebSocket gateway to the same http server (it claims
  // only /ws/* upgrades). Identity comes from the same Auth.js JWT the API trusts.
  app.get(GameSocketGateway).attach(app.getHttpServer() as HttpServer);

  logger.log(`API listening on :${port} (game sockets at /ws/*)`);
}

// "Boot" means the process EXITS. A refusal thrown above is a failed deploy
// only if nothing is left serving, so it is made explicit here and not left
// to how an unhandled rejection happens to be treated.
void bootstrap().catch((err: unknown) => {
  console.error("[api] FATAL:", err);
  process.exit(1);
});
