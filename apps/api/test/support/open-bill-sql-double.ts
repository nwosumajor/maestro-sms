// =============================================================================
// A double for the reminder sweep's raw SQL, modelling what the SQL MEANS
// =============================================================================
// The sweep reads its page in raw SQL (statuses as literals, so the partial
// index serves it — see FeesService.sendFeeReminders). A double that answered
// Prisma's `findMany` stopped seeing the sweep at all. This one models the
// CONTRACT, not the spelling:
//   - `count(*)`   → how many OPEN bills there are (the same set the page is
//                    drawn from, or `backlog` would be vouched for falsely);
//   - the page     → least recently reminded first (never-reminded before any),
//                    then due date, then id — capped by the query's LIMIT;
//   - the UPDATE   → ONE statement stamping `lastRemindedAt` on the ids it is
//                    given, which is what makes the next run advance.
// The DATE window is not modelled here; the real-database suites drive it.
// =============================================================================

export interface SweepBill {
  id: string;
  status?: string;
  dueDate: Date;
  lastRemindedAt?: Date | null;
}

const OPEN = new Set(["ISSUED", "PARTIALLY_PAID"]);

export function openBillSqlDouble<T extends SweepBill>(bills: T[], record: (call: string) => void = () => undefined) {
  const open = () => bills.filter((b) => !b.status || OPEN.has(b.status));
  return {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?");
      if (/count\(\*\)/i.test(text)) {
        record("invoice.count");
        return [{ n: open().length }];
      }
      record("invoice.findMany");
      const limit = Number(/LIMIT\s+(\d+)/i.exec(text)?.[1] ?? values.find((v) => typeof v === "number") ?? Infinity);
      // The ORDER the QUERY asks for, read off its own text — a double that
      // sorted by itself would pass a sweep whose ORDER BY had been broken.
      const orderBy = (/ORDER BY\s+([\s\S]*?)\s+LIMIT/i.exec(text)?.[1] ?? "")
        .split(",")
        .map((term) => {
          const t = term.trim();
          const col = (/"?(\w+)"?/.exec(t)?.[1] ?? "") as keyof SweepBill;
          return { col, desc: /\bDESC\b/i.test(t), nullsFirst: /NULLS FIRST/i.test(t) };
        })
        .filter((o) => o.col);
      const key = (b: SweepBill, col: keyof SweepBill) => {
        const v = b[col];
        return v instanceof Date ? v.getTime() : v ?? null;
      };
      return [...open()]
        .sort((a, b) => {
          for (const o of orderBy) {
            const x = key(a, o.col);
            const y = key(b, o.col);
            if (x === y) continue;
            if (x === null) return o.nullsFirst ? -1 : 1;
            if (y === null) return o.nullsFirst ? 1 : -1;
            const c = x < y ? -1 : 1;
            return o.desc ? -c : c;
          }
          return 0;
        })
        .slice(0, limit);
    }),
    $executeRaw: jest.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      record("invoice.updateMany");
      const ids = new Set((values.find(Array.isArray) as string[] | undefined) ?? []);
      const now = new Date();
      for (const b of bills) if (ids.has(b.id)) b.lastRemindedAt = now;
      return ids.size;
    }),
  };
}
