/**
 * The abandoned-upload sweep removes bytes nothing records — and only those.
 *
 * Pinned, against a privileged-client double that HONOURS the query's own
 * predicate (age cutoff), order and LIMIT, and the referenced-key lookup:
 *   - an upload unconfirmed for over a day: bytes deleted, then the row;
 *   - a younger one (maybe still uploading): untouched;
 *   - one a confirmed record names: bytes KEPT, the stale row cleared;
 *   - a store that refuses: counted `failed`, row kept for the next run;
 *   - the cap reports a BACKLOG and the next run advances;
 *   - no privileged client: says so (`skipped`), deletes nothing.
 */
import { AbandonedUploadService, ABANDONED_UPLOAD_BATCH } from "../../src/documents/abandoned-upload.service";

type Row = { id: string; fileKey: string; createdAt: Date };
const HOUR = 3_600_000;

function harness(rows: Row[], opts: { referenced?: string[]; failOn?: string[] } = {}) {
  const deleted: string[] = [];
  const sqlText = (q: { strings?: readonly string[]; sql?: string }) => (q.sql ?? (q.strings ?? []).join("?"));
  const client = {
    $queryRaw: async (q: { values: unknown[]; strings?: readonly string[]; sql?: string }) => {
      const text = sqlText(q);
      if (text.includes("workflow_attachment")) {
        const keys = q.values[0] as string[];
        return (opts.referenced ?? []).filter((k) => keys.includes(k)).map((key) => ({ key }));
      }
      const cutoff = q.values[0] as Date;
      const due = rows.filter((r) => r.createdAt < cutoff);
      if (text.includes("count(*)")) return [{ total: due.length }];
      const limit = q.values[1] as number;
      // Honour the query's OWN order: a double that sorted for itself passed a
      // sweep that had been flipped to newest-first.
      const dir = /"createdAt"\s+DESC/.test(text) ? -1 : 1;
      return [...due]
        .sort((a, b) => dir * (a.createdAt.getTime() - b.createdAt.getTime()) || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((r) => ({ id: r.id, fileKey: r.fileKey }));
    },
    pendingUpload: {
      delete: async ({ where }: { where: { id: string } }) => {
        const i = rows.findIndex((r) => r.id === where.id);
        return rows.splice(i, 1)[0];
      },
    },
  };
  const storage = {
    delete: async (key: string) => {
      if ((opts.failOn ?? []).includes(key)) throw new Error("store refused");
      deleted.push(key);
    },
  };
  const svc = new AbandonedUploadService({ client } as never, storage as never);
  return { svc, rows, deleted };
}

const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR);

describe("abandoned uploads", () => {
  it("removes the bytes of an upload unconfirmed for over a day, then its row", async () => {
    const h = harness([{ id: "1", fileKey: "workflow/S/r/old.pdf", createdAt: at(30) }]);
    const r = await h.svc.sweep();
    expect(h.deleted).toEqual(["workflow/S/r/old.pdf"]);
    expect(h.rows).toHaveLength(0);
    expect(r).toMatchObject({ removed: 1, failed: 0, backlog: 0 });
  });

  it("leaves a younger one alone — it may still be uploading", async () => {
    const h = harness([{ id: "1", fileKey: "workflow/S/r/new.pdf", createdAt: at(2) }]);
    const r = await h.svc.sweep();
    expect(h.deleted).toEqual([]);
    expect(h.rows).toHaveLength(1);
    expect(r.removed).toBe(0);
  });

  it("NEVER deletes bytes a confirmed record names — clears only the stale row", async () => {
    const h = harness([{ id: "1", fileKey: "discipline/S/c/kept.jpg", createdAt: at(48) }], { referenced: ["discipline/S/c/kept.jpg"] });
    const r = await h.svc.sweep();
    expect(h.deleted).toEqual([]);
    expect(h.rows).toHaveLength(0);
    expect(r).toMatchObject({ removed: 0, keptReferenced: 1 });
  });

  it("a store that refuses is counted and its row kept for the next run", async () => {
    const h = harness(
      [
        { id: "1", fileKey: "workflow/S/r/stuck.pdf", createdAt: at(40) },
        { id: "2", fileKey: "workflow/S/r/fine.pdf", createdAt: at(39) },
      ],
      { failOn: ["workflow/S/r/stuck.pdf"] },
    );
    const r = await h.svc.sweep();
    expect(r).toMatchObject({ removed: 1, failed: 1 });
    expect(h.rows.map((x) => x.id)).toEqual(["1"]);
  });

  it("reports the backlog beyond the cap, oldest first, and the next run advances", async () => {
    const rows = Array.from({ length: ABANDONED_UPLOAD_BATCH + 7 }, (_, i) => ({
      id: String(i).padStart(4, "0"),
      fileKey: `workflow/S/r/${i}.pdf`,
      createdAt: at(100 - i * 0.01),
    }));
    const h = harness(rows);
    const first = await h.svc.sweep();
    expect(first).toMatchObject({ removed: ABANDONED_UPLOAD_BATCH, backlog: 7 });
    expect(h.deleted[0]).toBe("workflow/S/r/0.pdf"); // the oldest went first
    const second = await h.svc.sweep();
    expect(second).toMatchObject({ removed: 7, backlog: 0 });
  });

  it("with no privileged database it says so and deletes nothing", async () => {
    const svc = new AbandonedUploadService({ client: null } as never, { delete: jest.fn() } as never);
    await expect(svc.sweep()).resolves.toMatchObject({ skipped: true, removed: 0 });
  });
});
