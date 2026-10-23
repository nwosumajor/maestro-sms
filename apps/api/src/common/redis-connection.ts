import { envOr } from "./env";

/**
 * The Redis connection BullMQ uses — the root queue module and the privileged-
 * operations channel read the SAME settings, so the API and the worker can
 * never be talking to two different Redises.
 */
export function redisConnection(): { host: string; port: number; password?: string; tls?: Record<string, never> } {
  return {
    host: envOr("REDIS_HOST", "127.0.0.1"),
    port: Number(envOr("REDIS_PORT", "6379")),
    // Set only when ElastiCache transit encryption + auth are enabled. An empty
    // REDIS_TLS leaves both off for the local/dev Redis.
    ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
    ...(process.env.REDIS_TLS === "true" ? { tls: {} } : {}),
  };
}
