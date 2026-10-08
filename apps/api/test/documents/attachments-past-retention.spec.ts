/**
 * Approval attachments are removed six years after their request is DECIDED.
 *
 * The privileged-client double applies the query's own predicate (decided
 * state, `updatedAt` before the cutoff, bytes not yet removed), its ORDER BY
 * direction and its LIMIT, so a sweep that stopped filtering, flipped its order
 * or lost its cap would fail here.
 */
import { AttachmentRetentionService, ATTACHMENT_RETENTION_BATCH } from "../../src/documents/attachment-retention.service";
import { attachmentRetainUntil } from "@sms/types";

type Att = { id: string; fileKey: string; schoolId: string; state: string; decidedAt: Date; bytesRemovedAt: Date | null };
const NOW = new Date("2032-10-08T00:00:00Z");
const yearsAgo = (y: number, extraDays = 0) => {
  const d = new Date(NOW);
  d.setUTCFullYear(d.getUTCFullYear() - y);
  d.setUTCDate(d.getUTCDate() - extraDays);
  return d;
};

function harness(atts: Att[], opts: { failOn?: string[]; vault?: Array<{ id: string; storageKey: string; schoolId: string }>; leaves?: Array<{ id: string; attachmentDocId: string | null }> } = {}) {
  const deleted: string[] = [];
  const vault = [...(opts.vault ?? [])];
  const leaves = [...(opts.leaves ?? [])];
  const text = (q: { strings?: readonly string[]; sql?: string }) => q.sql ?? (q.strings ?? []).join("?");
  const tx = {
    workflowAttachment: {
      update: async ({ where, data }: { where: { id: string }; data: { bytesRemovedAt: Date } }) => {
        const a = atts.find((x) => x.id === where.id)!;
        a.bytesRemovedAt = data.bytesRemovedAt;
        return a;
      },
    },
    document: {
      findFirst: async ({ where }: { where: { storageKey: string; schoolId: string } }) =>
        vault.find((d) => d.storageKey === where.storageKey && d.schoolId === where.schoolId) ?? null,
      delete: async ({ where }: { where: { id: string } }) => vault.splice(vault.findIndex((d) => d.id === where.id), 1)[0],
    },
    leaveRequest: {
      updateMany: async ({ where, data }: { where: { attachmentDocId: string }; data: { attachmentDocId: null } }) => {
        for (const l of leaves) if (l.attachmentDocId === where.attachmentDocId) l.attachmentDocId = data.attachmentDocId;
        return { count: 1 };
      },
    },
  };
  const client = {
    $queryRaw: async (q: { values: unknown[]; strings?: readonly string[]; sql?: string }) => {
      const cutoff = q.values[0] as Date;
      // Each clause is applied ONLY if the query carries it — a double that
      // filtered on its own would pass a sweep whose SQL dropped the clause.
      const sql = text(q);
      const decidedOnly = /state IN \('APPROVED', 'REJECTED'\)/.test(sql);
      const heldOnly = /"bytesRemovedAt" IS NULL/.test(sql);
      const due = atts.filter(
        (a) => (!heldOnly || a.bytesRemovedAt === null) && (!decidedOnly || ["APPROVED", "REJECTED"].includes(a.state)) && a.decidedAt < cutoff,
      );
      if (text(q).includes("count(*)")) return [{ total: due.length }];
      const dir = /"updatedAt"\s+DESC/.test(text(q)) ? -1 : 1;
      return [...due]
        .sort((a, b) => dir * (a.decidedAt.getTime() - b.decidedAt.getTime()) || a.id.localeCompare(b.id))
        .slice(0, q.values[1] as number)
        .map((a) => ({ id: a.id, fileKey: a.fileKey, schoolId: a.schoolId }));
    },
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  };
  const storage = {
    delete: async (key: string) => {
      if ((opts.failOn ?? []).includes(key)) throw new Error("store refused");
      deleted.push(key);
    },
  };
  return { svc: new AttachmentRetentionService({ client } as never, storage as never), atts, deleted, vault, leaves };
}

const att = (id: string, state: string, decidedAt: Date, fileKey = `workflow/S/r/${id}.pdf`): Att => ({ id, fileKey, schoolId: "S", state, decidedAt, bytesRemovedAt: null });

describe("approval attachments past retention", () => {
  it("removes the bytes of a file decided over six years ago, keeping the row stamped", async () => {
    const h = harness([att("a", "APPROVED", yearsAgo(6, 1))]);
    const r = await h.svc.sweep("SCHEDULED", NOW);
    expect(h.deleted).toEqual(["workflow/S/r/a.pdf"]);
    expect(h.atts[0].bytesRemovedAt).toEqual(NOW);
    expect(r).toMatchObject({ removed: 1, failed: 0 });
  });

  it("keeps a file decided five years ago, and any request still undecided however old", async () => {
    const h = harness([att("young", "REJECTED", yearsAgo(5)), att("pending", "PENDING_REVIEW", yearsAgo(9)), att("draft", "DRAFT", yearsAgo(9))]);
    const r = await h.svc.sweep("SCHEDULED", NOW);
    expect(h.deleted).toEqual([]);
    expect(r.removed).toBe(0);
  });

  it("a LEAVE sick note's Vault copy goes too, and the leave's link to it is cleared", async () => {
    const key = "schools/S/documents/d1/sick-note";
    const h = harness([att("leave", "APPROVED", yearsAgo(7), key)], {
      vault: [{ id: "d1", storageKey: key, schoolId: "S" }],
      leaves: [{ id: "l1", attachmentDocId: "d1" }],
    });
    const r = await h.svc.sweep("SCHEDULED", NOW);
    expect(h.deleted).toEqual([key]);
    expect(h.vault).toHaveLength(0);
    expect(h.leaves[0].attachmentDocId).toBeNull();
    expect(r).toMatchObject({ removed: 1, vaultCopiesRemoved: 1 });
  });

  it("a store that refuses is counted and NOT stamped, so the next run retries it", async () => {
    const h = harness([att("stuck", "APPROVED", yearsAgo(8))], { failOn: ["workflow/S/r/stuck.pdf"] });
    const r = await h.svc.sweep("SCHEDULED", NOW);
    expect(r).toMatchObject({ removed: 0, failed: 1 });
    expect(h.atts[0].bytesRemovedAt).toBeNull();
  });

  it("works oldest decision first, reports the backlog, and the next run advances", async () => {
    const atts = Array.from({ length: ATTACHMENT_RETENTION_BATCH + 3 }, (_, i) => att(`x${String(i).padStart(4, "0")}`, "APPROVED", yearsAgo(10, -i)));
    const h = harness(atts);
    const first = await h.svc.sweep("SCHEDULED", NOW);
    expect(first).toMatchObject({ removed: ATTACHMENT_RETENTION_BATCH, backlog: 3 });
    expect(h.deleted[0]).toBe("workflow/S/r/x0000.pdf");
    expect((await h.svc.sweep("SCHEDULED", NOW)).removed).toBe(3);
  });

  it("the screens' 'kept until' date and the sweep's cutoff are the same arithmetic", () => {
    const decided = new Date("2026-03-15T10:00:00Z");
    expect(attachmentRetainUntil("APPROVED", decided)?.toISOString()).toBe("2032-03-15T10:00:00.000Z");
    expect(attachmentRetainUntil("PENDING_REVIEW", decided)).toBeNull();
  });
});
