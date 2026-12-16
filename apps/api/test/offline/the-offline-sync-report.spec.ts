/**
 * The school's offline-sync report — the pure parts, and the gate that keeps
 * its names complete.
 *
 * The SQL is driven against real Postgres in offline-against-real-postgres.e2e-spec.
 */
import { apiRoutes } from "../support/api-routes";
import { offlineReportFields } from "../../src/common/idempotency.interceptor";
import { OFFLINE_ROUTE_KINDS, kindOf, outcomeOf, reasonOf } from "../../src/admin/offline-sync.service";

describe("what the device says about an item, for the report", () => {
  const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);

  it("keeps a believable recorded moment and the decoded label", () => {
    const at = NOW - 3 * 3600_000;
    const out = offlineReportFields(
      { "x-offline-recorded-at": String(at), "x-offline-label": encodeURIComponent("Register — JSS 1 Ọ̀mọ, 15 Dec") },
      NOW,
    );
    expect(out.recordedAt?.getTime()).toBe(at);
    expect(out.label).toBe("Register — JSS 1 Ọ̀mọ, 15 Dec");
  });

  it("drops, never refuses, what it cannot believe: the future, the ancient, junk, a bad encoding", () => {
    for (const at of [String(NOW + 10 * 60_000), String(NOW - 90 * 86_400_000), "yesterday", "-5", "1e12"]) {
      expect(offlineReportFields({ "x-offline-recorded-at": at }, NOW).recordedAt).toBeNull();
    }
    expect(offlineReportFields({ "x-offline-label": "%E0%A4%A" }, NOW).label).toBeNull();
    expect(offlineReportFields({}, NOW)).toEqual({ recordedAt: null, label: null });
  });

  it("strips control characters and caps the label — it is shown on an admin page", () => {
    const out = offlineReportFields({ "x-offline-label": encodeURIComponent(`a\u0000b\nc${"x".repeat(500)}`) }, NOW);
    expect(out.label).not.toMatch(/[\u0000-\u001f]/);
    expect(out.label!.length).toBe(120);
    expect(out.label!.startsWith("a b c")).toBe(true);
  });
});

describe("reading a stored outcome", () => {
  it("names a refusal in the server's own words, never the whole body", () => {
    expect(reasonOf({ statusCode: 409, message: "Test score changed", error: "Conflict" })).toBe("Test score changed");
    expect(reasonOf({ message: ["date must be a day", "classId is required"] })).toBe("date must be a day; classId is required");
    expect(reasonOf({ statusCode: 400 })).toBeNull();
    expect(reasonOf(null)).toBeNull();
  });

  it("a claim with no stored outcome is still processing, whatever its status code", () => {
    expect(outcomeOf("DONE", 201)).toBe("ACCEPTED");
    expect(outcomeOf("DONE", 409)).toBe("REFUSED");
    expect(outcomeOf("PENDING", null)).toBe("PROCESSING");
    expect(outcomeOf("DONE", null)).toBe("PROCESSING");
  });
});

/**
 * EVERY ROUTE THE OFFLINE QUEUE CAN SEND TO HAS A NAME A PRINCIPAL READS.
 * Computed from source: each handler decorated with the IdempotencyInterceptor,
 * its controller prefix joined to its own path. A new offline door with no entry
 * would show on the report as a raw route template.
 */
describe("every offline route has a name", () => {
  // The shared extractor (test/support/api-routes) resolves each route against
  // its OWN controller and reads the whole decorator run around it.
  const routes = apiRoutes()
    .filter((r) => /UseInterceptors\(IdempotencyInterceptor\)/.test(r.block))
    .map((r) => r.key);

  it("found the offline doors (a gate that scanned nothing proves nothing)", () => {
    expect(routes.length).toBeGreaterThanOrEqual(8);
  });

  it.each(routes)("%s has a name on the report", (route) => {
    expect(OFFLINE_ROUTE_KINDS[route]).toBeDefined();
    expect(kindOf(route)).not.toBe(route);
  });

  it("names no route that is not an offline door (a stale name is a claim)", () => {
    expect(Object.keys(OFFLINE_ROUTE_KINDS).sort()).toEqual([...new Set(routes)].sort());
  });
});
