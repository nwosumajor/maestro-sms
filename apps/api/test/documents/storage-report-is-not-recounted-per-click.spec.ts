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

const GB = 1024 ** 3;
const S3 = "33333333-3333-4333-8333-333333333333";

/** A client that answers each statement BY ITS SQL — the usage aggregate, the
 *  on-roll pupil count — so a test counts aggregate computations, not round
 *  trips, and the per-school read (narrowed by a bound school id) gets only
 *  that school's rows, as the real WHERE would give it. */
function harness(opts: { usage?: Array<{ schoolId: string; cat: string; files: number; bytes: number; unsized: number }>; students?: Record<string, number>; subs?: Array<{ schoolId: string; priceMinor: bigint | null; currency: string | null; billingCycle: string }> } = {}) {
  let queries = 0;
  let failNext = false;
  let release: (() => void) | null = null;
  const usage = opts.usage ?? [
    { schoolId: S1, cat: "vault", files: 3, bytes: 3_000, unsized: 0 },
    { schoolId: S2, cat: "vault", files: 1, bytes: 9_000, unsized: 0 },
    { schoolId: S2, cat: "recordings", files: 1, bytes: 1_000, unsized: 0 },
  ];
  const students = opts.students ?? { [S1]: 10, [S2]: 10 };
  const subs = opts.subs ?? [];
  const client = {
    $queryRaw: jest.fn(async (q: { sql: string; values: unknown[] }) => {
      if (q.sql.includes("user_role")) {
        const only = q.values.find((v) => typeof v === "string" && v in students) as string | undefined;
        return Object.entries(students)
          .filter(([id]) => !only || id === only)
          .map(([schoolId, n]) => ({ schoolId, students: n }));
      }
      const only = q.values.find((v) => typeof v === "string" && /^[0-9a-f-]{36}$/.test(v)) as string | undefined;
      if (!only) {
        queries++;
        if (release) await new Promise<void>((r) => (release = r));
        if (failNext) {
          failNext = false;
          throw new Error("canceling statement due to statement timeout");
        }
      }
      return usage.filter((r) => !only || r.schoolId === only);
    }),
    school: {
      findMany: jest.fn(async () => [{ id: S1, name: "One" }, { id: S2, name: "Two" }, { id: S3, name: "Three" }]),
      findFirst: jest.fn(async ({ where }: { where: { id: string } }) => ([S1, S2, S3].includes(where.id) ? { id: where.id, name: "School" } : null)),
    },
    schoolSubscription: {
      findMany: jest.fn(async () => subs),
      findFirst: jest.fn(async ({ where }: { where: { schoolId: string } }) => subs.find((x) => x.schoolId === where.schoolId) ?? null),
    },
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

describe("what the operator's storage figures mean", () => {
  // Typical = the MEDIAN bytes per pupil over schools with pupils. S1 and S2
  // hold 1 GB per pupil; S3 holds 10 GB per pupil — 10x typical, and over the
  // 1 GB floor, so heavy. S3 is also the SMALLEST school by pupils.
  const usage = [
    { schoolId: S1, cat: "vault", files: 100, bytes: 100 * GB, unsized: 0 },
    { schoolId: S2, cat: "vault", files: 200, bytes: 200 * GB, unsized: 0 },
    { schoolId: S3, cat: "recordings", files: 50, bytes: 50 * GB, unsized: 0 },
  ];
  const students = { [S1]: 100, [S2]: 200, [S3]: 5 };

  it("ranks by size by default, and by per-pupil weight when asked", async () => {
    const h = harness({ usage, students });
    const bySize = await h.svc.forPlatform(1);
    expect(bySize.items.map((s) => s.schoolId)).toEqual([S2, S1, S3]);
    const byWeight = await h.svc.forPlatform(1, "perStudent");
    expect(byWeight.items.map((s) => s.schoolId)).toEqual([S3, S2, S1]);
    expect(h.queries()).toBe(1); // both orders from ONE computation
  });

  it("flags the school far above typical per pupil — and counts heavy users over the whole platform", async () => {
    const h = harness({ usage, students });
    const page = await h.svc.forPlatform(1);
    expect(page.typicalBytesPerStudent).toBe(GB);
    const three = page.items.find((s) => s.schoolId === S3)!;
    expect(three.timesTypical).toBeCloseTo(10);
    expect(three.heavy).toBe(true);
    expect(page.items.filter((s) => s.heavy).map((s) => s.schoolId)).toEqual([S3]);
    expect(page.heavyCount).toBe(1);
  });

  it("a school with nobody on roll has no per-pupil figure — not an infinite one, and not heavy", async () => {
    const h = harness({ usage, students: { [S1]: 100, [S2]: 200, [S3]: 0 } });
    const three = (await h.svc.forPlatform(1)).items.find((s) => s.schoolId === S3)!;
    expect(three.bytesPerStudent).toBeNull();
    expect(three.timesTypical).toBeNull();
    expect(three.heavy).toBe(false);
  });

  it("compares cost with price ONLY in the same currency, and says why otherwise", async () => {
    const h = harness({
      usage,
      students,
      subs: [
        { schoolId: S1, priceMinor: BigInt(30_000), currency: "USD", billingCycle: "TERM" }, // $300 a term = $100/month
        { schoolId: S2, priceMinor: BigInt(50_000_000), currency: "NGN", billingCycle: "TERM" },
      ],
    });
    const items = (await h.svc.forPlatform(1)).items;
    const one = items.find((s) => s.schoolId === S1)!.costVsPrice;
    expect(one).toMatchObject({ comparable: true, monthlyPriceUsd: 100 });
    if (one.comparable) expect(one.share).toBeCloseTo((100 * 0.023) / 100);
    const two = items.find((s) => s.schoolId === S2)!.costVsPrice;
    expect(two).toEqual({ comparable: false, reason: expect.stringMatching(/NGN.*no exchange rate/) });
    expect(items.find((s) => s.schoolId === S3)!.costVsPrice).toEqual({ comparable: false, reason: expect.stringMatching(/No paid subscription/) });
  });

  it("one school's operator page: its OWN figures live, against the cached typical, with every retention rule", async () => {
    const h = harness({ usage, students });
    const page = await h.svc.forSchoolAsOperator(S3);
    expect(page.school.totalBytes).toBe(50 * GB);
    expect(page.school.students).toBe(5);
    expect(page.school.heavy).toBe(true);
    expect(page.typicalBytesPerStudent).toBe(GB);
    expect(page.retention.map((r) => r.key).sort()).toEqual(page.school.categories.map((c) => c.key).sort());
    expect(page.retention.find((r) => r.key === "cvs")!.rule).toMatch(/removed 6 months after being turned down/);
  });

  it("a school that is not a customer school is a 404", async () => {
    const h = harness({ usage, students });
    await expect(h.svc.forSchoolAsOperator("44444444-4444-4444-8444-444444444444")).rejects.toThrow(/School not found/);
  });
});
