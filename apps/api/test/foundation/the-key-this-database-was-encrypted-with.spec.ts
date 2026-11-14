// =============================================================================
// The encryption key must be the one this database was written with
// =============================================================================
// A DIFFERENT key is a perfectly well-formed key, so the configuration check
// passed it — and the application started, read every encrypted value as
// nothing, and wrote new ones under a key the old data could not be opened
// with. It happened to a local database when a settings file was replaced by
// its template; in production the same thing follows a regenerated secret.
// =============================================================================

import { encryptField, keyFingerprint } from "../../src/foundation/field-crypto";
import { assertKeyMatchesDatabase } from "../../src/foundation/key-check";
import { assertApiKeyMatchesDatabase, assertWorkerKeyMatchesDatabase } from "../../src/foundation/key-check.boot";

const KEY_A = Buffer.alloc(32, 21).toString("base64");
const KEY_B = Buffer.alloc(32, 22).toString("base64");
const SCHOOL = "11111111-1111-1111-1111-111111111111";
const use = (k: string | null) => { if (k === null) delete process.env.DATA_ENCRYPTION_KEY; else process.env.DATA_ENCRYPTION_KEY = k; };
const fingerprintOf = (k: string) => { use(k); return keyFingerprint()!; };
const encryptedUnder = (k: string, plain: string) => { use(k); return encryptField(plain, SCHOOL) as string; };

afterAll(() => use(null));

describe("the rule", () => {
  it("MATCH: the stored fingerprint is this key's", async () => {
    const stored = fingerprintOf(KEY_A);
    use(KEY_A);
    await expect(assertKeyMatchesDatabase({ read: async () => stored })).resolves.toBe("MATCH");
  });

  it("REFUSES a different key, names the way out, and never says 'generate a new one' is an option", async () => {
    const stored = fingerprintOf(KEY_A);
    use(KEY_B);
    const refusal = assertKeyMatchesDatabase({ read: async () => stored, stamp: jest.fn(), sample: async () => [] });
    await expect(refusal).rejects.toThrow(/not the key this database was encrypted with/);
    await expect(assertKeyMatchesDatabase({ read: async () => stored })).rejects.toThrow(/Restore the ORIGINAL key/);
  });

  it("a mismatch never stamps — a wrong key must not overwrite the record of the right one", async () => {
    const stored = fingerprintOf(KEY_A);
    use(KEY_B);
    const stamp = jest.fn();
    await expect(assertKeyMatchesDatabase({ read: async () => stored, stamp, sample: async () => [] })).rejects.toThrow();
    expect(stamp).not.toHaveBeenCalled();
  });

  it("the API (no stamp) starts on a database nobody has stamped yet", async () => {
    use(KEY_A);
    await expect(assertKeyMatchesDatabase({ read: async () => null })).resolves.toBe("NOT_STAMPED");
  });

  it("FIRST STAMP on a new database: nothing to prove against, the key is recorded", async () => {
    use(KEY_A);
    const stamp = jest.fn(async (fp: string) => fp);
    await expect(assertKeyMatchesDatabase({ read: async () => null, stamp, sample: async () => [] })).resolves.toBe("STAMPED");
    expect(stamp).toHaveBeenCalledWith(keyFingerprint());
  });

  it("FIRST STAMP on a database that already holds data: a key that reads it is recorded", async () => {
    const rows = [{ value: encryptedUnder(KEY_A, "120000"), schoolId: SCHOOL }];
    use(KEY_A);
    await expect(assertKeyMatchesDatabase({ read: async () => null, stamp: async (fp) => fp, sample: async () => rows })).resolves.toBe("STAMPED");
  });

  // THE CASE THAT MATTERS MOST. The first run of this check on a live database
  // must not take whatever key happens to be configured and call it the right
  // one — that would enshrine exactly the mistake it exists to catch.
  it("FIRST STAMP REFUSES a key that cannot read what is already stored, and stamps nothing", async () => {
    const rows = [{ value: encryptedUnder(KEY_A, "120000"), schoolId: SCHOOL }];
    use(KEY_B);
    const stamp = jest.fn(async (fp: string) => fp);
    await expect(assertKeyMatchesDatabase({ read: async () => null, stamp, sample: async () => rows })).rejects.toThrow(/not the key this database was encrypted with/);
    expect(stamp).not.toHaveBeenCalled();
  });

  it("ONE unreadable value among readable ones is enough to refuse", async () => {
    const rows = [
      { value: encryptedUnder(KEY_B, "a"), schoolId: SCHOOL },
      { value: encryptedUnder(KEY_A, "b"), schoolId: SCHOOL },
    ];
    use(KEY_B);
    const stamp = jest.fn(async (fp: string) => fp);
    await expect(assertKeyMatchesDatabase({ read: async () => null, stamp, sample: async () => rows })).rejects.toThrow();
    expect(stamp).not.toHaveBeenCalled();
  });

  it("two processes stamping at once: the one that lost is refused if its key differs", async () => {
    use(KEY_B);
    const other = fingerprintOf(KEY_A);
    use(KEY_B);
    await expect(assertKeyMatchesDatabase({ read: async () => null, stamp: async () => other, sample: async () => [] })).rejects.toThrow();
  });

  it("with no key configured there is nothing to compare — that refusal belongs to the configuration check", async () => {
    use(null);
    const read = jest.fn();
    await expect(assertKeyMatchesDatabase({ read })).resolves.toBe("NO_KEY");
    expect(read).not.toHaveBeenCalled();
  });
});

describe("the two processes", () => {
  const log = { log: jest.fn(), warn: jest.fn() };
  beforeEach(() => { log.log.mockClear(); log.warn.mockClear(); });

  it("API: a WRONG key refuses to start", async () => {
    const stored = fingerprintOf(KEY_A);
    use(KEY_B);
    const client = { encryptionKeyCheck: { findUnique: jest.fn().mockResolvedValue({ fingerprint: stored }) } };
    await expect(assertApiKeyMatchesDatabase(client as never, log)).rejects.toThrow(/not the key/);
  });

  it("API: 'could not ask' is NOT 'wrong' — a database that is not up yet does not become a crash loop, and it says so", async () => {
    use(KEY_A);
    const client = { encryptionKeyCheck: { findUnique: jest.fn().mockRejectedValue(new Error("Can't reach database server")) } };
    await expect(assertApiKeyMatchesDatabase(client as never, log)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("could not compare"));
  });

  it("API: never writes — it is handed no way to", async () => {
    use(KEY_A);
    const client = { encryptionKeyCheck: { findUnique: jest.fn().mockResolvedValue(null) }, $executeRaw: jest.fn(), $queryRaw: jest.fn() };
    await assertApiKeyMatchesDatabase(client as never, log);
    expect(client.$executeRaw).not.toHaveBeenCalled();
    expect(client.$queryRaw).not.toHaveBeenCalled();
  });

  it("WORKER: fails CLOSED when it cannot ask — the API's leniency rests on this", async () => {
    use(KEY_A);
    const client = { encryptionKeyCheck: { findUnique: jest.fn().mockRejectedValue(new Error("Can't reach database server")) } };
    await expect(assertWorkerKeyMatchesDatabase(client as never, log)).rejects.toThrow(/reach database/);
  });

  it("WORKER: samples, then stamps with an insert that cannot overwrite, and reads back what is stored", async () => {
    use(KEY_A);
    const fp = keyFingerprint()!;
    const findUnique = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ fingerprint: fp });
    const $executeRaw = jest.fn().mockResolvedValue(1);
    const client = { encryptionKeyCheck: { findUnique }, $queryRaw: jest.fn().mockResolvedValue([]), $executeRaw };
    await assertWorkerKeyMatchesDatabase(client as never, log);
    // `$executeRaw(Prisma.sql)` takes ONE Sql object: read its text, not args.
    const sql = ($executeRaw.mock.calls[0][0] as { sql: string }).sql;
    expect(sql).toContain("ON CONFLICT (id) DO NOTHING");
    expect(sql).not.toMatch(/DO UPDATE/i);
    expect(client.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("WORKER: once stamped, a start is ONE read — no sample, no write", async () => {
    use(KEY_A);
    const client = { encryptionKeyCheck: { findUnique: jest.fn().mockResolvedValue({ fingerprint: keyFingerprint() }) }, $queryRaw: jest.fn(), $executeRaw: jest.fn() };
    await assertWorkerKeyMatchesDatabase(client as never, log);
    expect(client.encryptionKeyCheck.findUnique).toHaveBeenCalledTimes(1);
    expect(client.$queryRaw).not.toHaveBeenCalled();
    expect(client.$executeRaw).not.toHaveBeenCalled();
  });
});
