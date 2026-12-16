// The outbox is where a register taken in a dead zone, or a gate scan in a power
// cut, waits. Each rule below is a way it could lose or double a record.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { flush, enqueue, listOutbox, retry } from "@/lib/offline/outbox";
import { memoryStore, CACHE_MAX_AGE_MS } from "@/lib/offline/store";
import { pruneOfflineLists, recall, remember } from "@/lib/offline/cache";
import { _setOffset, learnServerClock, serverNow } from "@/lib/offline/clock";
import { codeFromSchedule } from "@/components/hr/KioskDisplay";
import { OFFLINE_PAGES, OFFLINE_PAGE_PREFIXES } from "@/components/offline/OfflineProvider";

type Reply = { status: number; body?: unknown } | "network";
function server(replies: Reply[]) {
  const calls: Array<{ url: string; key: string; body: unknown }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, key: (init.headers as Record<string, string>)["Idempotency-Key"]!, body: JSON.parse(String(init.body)) });
    const r = replies.shift() ?? { status: 201, body: {} };
    if (r === "network") throw new TypeError("Failed to fetch");
    return {
      ok: r.status < 400,
      status: r.status,
      headers: { get: () => null },
      json: async () => r.body ?? {},
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { calls, impl };
}

async function three(store = memoryStore()) {
  await enqueue({ userId: "t1", path: "hr/attendance/clock-in", body: { n: 1 }, label: "in", occurredAt: 1000 }, store);
  await enqueue({ userId: "t1", path: "members/scan/A", body: { n: 2 }, label: "scan", occurredAt: 2000 }, store);
  await enqueue({ userId: "t1", path: "hr/attendance/clock-out", body: { n: 3 }, label: "out", occurredAt: 3000 }, store);
  return store;
}

describe("work recorded offline", () => {
  it("is sent oldest first, each with its own unchanging key, and removed only on success", async () => {
    const store = await three();
    const keys = (await listOutbox(store)).map((i) => i.id);
    const { calls, impl } = server([]);
    const out = await flush("t1", { store, fetchImpl: impl });
    expect(out.sent).toBe(3);
    expect(calls.map((c) => c.url)).toEqual(["/api/sms/hr/attendance/clock-in", "/api/sms/members/scan/A", "/api/sms/hr/attendance/clock-out"]);
    expect(calls.map((c) => c.key)).toEqual(keys);
    expect(await listOutbox(store)).toHaveLength(0);
  });

  it("stops at the first PASSING failure so nothing overtakes it — and resends with the SAME key", async () => {
    const store = await three();
    const first = server([{ status: 201 }, "network"]);
    const out = await flush("t1", { store, fetchImpl: first.impl });
    expect(out).toMatchObject({ sent: 1, stoppedOn: "offline" });
    expect(first.calls).toHaveLength(2); // the clock-out was NOT tried before the scan
    const left = await listOutbox(store);
    expect(left.map((i) => i.label)).toEqual(["scan", "out"]);
    const again = server([]);
    await flush("t1", { store, fetchImpl: again.impl, force: true });
    expect(again.calls[0]!.key).toBe(first.calls[1]!.key);
  });

  it("a server refusal is KEPT, in the server's words, for a person — never silently dropped", async () => {
    const store = await three();
    const { impl } = server([{ status: 409, body: { message: "Clock-in is open 07:00–09:00" } }]);
    const out = await flush("t1", { store, fetchImpl: impl });
    expect(out.attention).toBe(1);
    const items = await listOutbox(store);
    expect(items.find((i) => i.label === "in")).toMatchObject({ state: "ATTENTION", error: "Clock-in is open 07:00–09:00" });
    await retry(items[0]!.id, store);
    expect((await listOutbox(store))[0]!.state).toBe("WAITING");
  });

  it("'still processing' (409 IDEMPOTENCY_IN_PROGRESS), 5xx, 429 and a signed-out 401 are retried, not refused", async () => {
    for (const reply of [
      { status: 409, body: { code: "IDEMPOTENCY_IN_PROGRESS", message: "still processing" } },
      { status: 503 },
      { status: 429 },
      { status: 401 },
    ]) {
      const store = await three();
      const { impl } = server([reply]);
      const out = await flush("t1", { store, fetchImpl: impl });
      expect(out.attention).toBe(0);
      const item = (await listOutbox(store))[0]!;
      expect(item.state).toBe("WAITING");
      expect(item.attempts).toBe(1);
      expect(item.nextAttemptAt).toBeGreaterThan(Date.now());
    }
  });

  it("waits out its backoff unless forced (the connection just came back)", async () => {
    const store = await three();
    await flush("t1", { store, fetchImpl: server(["network"]).impl });
    const waiting = server([]);
    expect((await flush("t1", { store, fetchImpl: waiting.impl })).sent).toBe(0);
    expect(waiting.calls).toHaveLength(0);
    expect((await flush("t1", { store, fetchImpl: waiting.impl, force: true })).sent).toBe(3);
  });

  it("is only ever sent as the person who recorded it", async () => {
    const store = await three();
    await enqueue({ userId: "other", path: "members/scan/B", body: {}, label: "theirs", occurredAt: 500 }, store);
    const { calls, impl } = server([]);
    await flush("t1", { store, fetchImpl: impl });
    expect(calls.map((c) => c.url)).not.toContain("/api/sms/members/scan/B");
    expect((await listOutbox(store)).map((i) => i.label)).toEqual(["theirs"]);
  });
});

describe("lists kept for offline use", () => {
  it("are refused to anybody but the person who fetched them, and expire", async () => {
    const store = memoryStore();
    await remember("roll:c1:2026-12-15", "t1", { students: [1, 2] }, store);
    expect(await recall("roll:c1:2026-12-15", "t1", store)).toMatchObject({ data: { students: [1, 2] } });
    expect(await recall("roll:c1:2026-12-15", "intruder", store)).toBeNull();
    expect(await recall("roll:c1:2026-12-15", "t1", store, Date.now() + CACHE_MAX_AGE_MS + 1)).toBeNull();
  });
});

describe("the device keeps the SERVER's time", () => {
  afterEach(() => _setOffset(0));
  it("learns the gap from a reply's Date header and applies it to every stamp", () => {
    const device = Date.parse("2026-12-15T08:00:00Z");
    // This phone is 90 minutes slow.
    learnServerClock({ headers: { get: () => "Tue, 15 Dec 2026 09:30:00 GMT" } }, device);
    expect(serverNow(device)).toBe(Date.parse("2026-12-15T09:30:00Z"));
  });
});

describe("the kiosk display offline", () => {
  const s = { stepSeconds: 30, fromMs: 1_000_000_020_000, codes: ["111111", "222222", "333333"] };
  it("shows the code for the moment, and nothing past the schedule's end", () => {
    expect(codeFromSchedule(s, s.fromMs + 5_000)).toEqual({ code: "111111", until: s.fromMs + 30_000 });
    expect(codeFromSchedule(s, s.fromMs + 61_000)?.code).toBe("333333");
    expect(codeFromSchedule(s, s.fromMs + 90_000)).toBeNull();
    expect(codeFromSchedule(s, s.fromMs - 1)).toBeNull();
  });
});

describe("the pages that open offline", () => {
  const sw = readFileSync(join(__dirname, "../../public/sw.js"), "utf8");
  it("are the SAME list in the service worker and in the app", () => {
    const m = /const OFFLINE_PAGES = (\[[^\]]*\]);/.exec(sw);
    expect(m).not.toBeNull();
    const fromSw = JSON.parse(m![1]!) as string[];
    expect(fromSw.length).toBeGreaterThan(0);
    expect(fromSw).toEqual([...OFFLINE_PAGES]);
    const p = /const OFFLINE_PAGE_PREFIXES = (\[[^\]]*\]);/.exec(sw);
    expect(p).not.toBeNull();
    expect(JSON.parse(p![1]!)).toEqual([...OFFLINE_PAGE_PREFIXES]);
  });
  it("never include the API — tenant data is network-only", () => {
    expect(sw).toMatch(/url\.pathname\.startsWith\("\/api\/"\)\) return;/);
    expect(OFFLINE_PAGES.some((p) => p.startsWith("/api"))).toBe(false);
  });
});

describe("the replay guard grows with OFFLINE use, not with all traffic", () => {
  // Every keyed request stores a row. A key on every ONLINE register save, scan
  // and clock-in was a row per action, fleet-wide: ~68 million kept at 5,000
  // schools. Only the queue's sends carry one (plus the payment checkout, whose
  // key guards a charge). Online repeats are harmless on their own: an unchanged
  // register notifies nobody, a clock-in is once a day, and a scan states its
  // moment so the server answers one it already has.
  const ALLOWED = ["lib/offline/outbox.ts", "components/fees/PayOnlineButton.tsx", "components/fees/PayBillsForm.tsx"];
  const root = join(__dirname, "../..");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      if (n === "node_modules" || n === ".next" || n === "__tests__") continue;
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(n)) files.push(p.slice(root.length + 1));
    }
  };
  for (const d of ["components", "lib", "app"]) walk(join(root, d));
  it("walked the app", () => expect(files.length).toBeGreaterThan(300));
  it("only the outbox (and the payment checkout) send an Idempotency-Key", () => {
    const senders = files.filter((f) => /["']Idempotency-Key["']\s*:/.test(readFileSync(join(root, f), "utf8")));
    expect(senders.sort()).toEqual([...ALLOWED].sort());
  });
});

describe("pupils typed in during an outage (drafts)", () => {
  it("survive what the offline LISTS do not — a sign-out clears the lists, never the drafts", async () => {
    const store = memoryStore();
    await store.draftPut({ key: "sis-registration", userId: "t1", savedAt: 1, data: [{ name: "Ada Obi" }] });
    await store.cachePut({ key: "roll:c1:d", userId: "t1", savedAt: Date.now(), data: {} });
    await store.cacheClear(); // what sign-out does
    expect(await store.draftGet("sis-registration")).toMatchObject({ userId: "t1", data: [{ name: "Ada Obi" }] });
    expect(await store.cacheGet("roll:c1:d")).toBeNull();
  });
});

describe("a send that never answers", () => {
  it("does not hold the queue — it times out, is kept, and the NEXT run sends it", async () => {
    const store = await three();
    const hang = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    const out = await flush("t1", { store, fetchImpl: hang, timeoutMs: 20 });
    expect(out.stoppedOn).toBe("offline");
    const first = (await listOutbox(store))[0]!;
    expect(first).toMatchObject({ state: "WAITING", attempts: 1, error: "No answer from the school's system" });
    // A later run is not stuck behind the first.
    const ok = server([]);
    expect((await flush("t1", { store, fetchImpl: ok.impl, force: true })).sent).toBe(3);
    expect(ok.calls[0]!.key).toBe(first.id);
  });
});

describe("the device does not fill up over the years", () => {
  it("a list past its age is DELETED when the app opens, not merely ignored", async () => {
    const store = memoryStore();
    const old = Date.now() - CACHE_MAX_AGE_MS - 60_000;
    for (let d = 0; d < 30; d++) await store.cachePut({ key: `roll:c1:day${d}`, userId: "t1", savedAt: old, data: {} });
    await store.cachePut({ key: "roll:c1:today", userId: "t1", savedAt: Date.now(), data: {} });
    expect(await pruneOfflineLists(store)).toBe(30);
    expect(await store.cacheGet("roll:c1:day0")).toBeNull();
    expect(await store.cacheGet("roll:c1:today")).not.toBeNull();
  });
});
