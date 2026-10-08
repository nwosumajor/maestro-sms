/**
 * The operator's storage report sums EVERY file row on the platform — measured
 * 800 ms at 2,000 schools / 2.3M rows, growing with the platform's lifetime —
 * and it used to do so on every page load, including each click through the
 * same ranking. It is now computed once per PLATFORM_STORAGE_TTL_MS and reused.
 *
 * Pinned against the real service with a counting client:
 *   - page 2 reuses the aggregate page 1 computed;
 *   - two operators loading at once share ONE computation;
 *   - a failed computation is not cached (the next load tries again);
 *   - after the TTL it is recounted, and the page says when it was counted.
 */
import { PLATFORM_STORAGE_TTL_MS, StorageUsageService } from "../../src/documents/storage-usage.service";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";

function harness() {
  let queries = 0;
  let failNext = false;
  let release: (() => void) | null = null;
  const client = {
    $queryRaw: jest.fn(async () => {
      queries++;
      if (release) await new Promise<void>((r) => (release = r));
      if (failNext) {
        failNext = false;
        throw new Error("canceling statement due to statement timeout");
      }
      return [
        { schoolId: S1, cat: "vault", files: 3, bytes: 3_000, unsized: 0 },
        { schoolId: S2, cat: "vault", files: 1, bytes: 9_000, unsized: 0 },
        { schoolId: S2, cat: "recordings", files: 1, bytes: 1_000, unsized: 0 },
      ];
    }),
    school: { findMany: jest.fn(async () => [{ id: S1, name: "One" }, { id: S2, name: "Two" }]) },
  };
  const svc = new StorageUsageService({} as never, { client } as never);
  return {
    svc,
    queries: () => queries,
    failOnce: () => (failNext = true),
    hold: () => (release = () => undefined),
    letGo: () => (release as unknown as () => void)(),
  };
}

let now = Date.UTC(2026, 9, 8, 12, 0, 0);
beforeEach(() => jest.spyOn(Date, "now").mockImplementation(() => now));
afterEach(() => jest.restoreAllMocks());

describe("the platform storage report is not recounted per click", () => {
  it("page 2 reuses the aggregate page 1 computed — and the ranking is still right", async () => {
    const h = harness();
    const p1 = await h.svc.forPlatform(1);
    await h.svc.forPlatform(2);
    expect(h.queries()).toBe(1);
    expect(p1.items.map((s) => s.schoolName)).toEqual(["Two", "One"]);
    expect(p1.platform.totalBytes).toBe(13_000);
  });

  it("two operators loading at once share ONE computation", async () => {
    const h = harness();
    h.hold();
    const a = h.svc.forPlatform(1);
    const b = h.svc.forPlatform(1);
    await new Promise((r) => setImmediate(r));
    h.letGo();
    await Promise.all([a, b]);
    expect(h.queries()).toBe(1);
  });

  it("a failed computation is not cached — the next load tries again", async () => {
    const h = harness();
    h.failOnce();
    await expect(h.svc.forPlatform(1)).rejects.toThrow(/timeout/);
    await h.svc.forPlatform(1);
    expect(h.queries()).toBe(2);
  });

  it("is recounted after the TTL, and says when it was counted", async () => {
    const h = harness();
    const first = await h.svc.forPlatform(1);
    expect(new Date(first.computedAt).getTime()).toBe(now);
    expect(first.refreshSeconds).toBe(PLATFORM_STORAGE_TTL_MS / 1000);
    now += PLATFORM_STORAGE_TTL_MS - 1;
    await h.svc.forPlatform(1);
    expect(h.queries()).toBe(1);
    now += 2;
    const later = await h.svc.forPlatform(1);
    expect(h.queries()).toBe(2);
    expect(new Date(later.computedAt).getTime()).toBe(now);
  });
});
