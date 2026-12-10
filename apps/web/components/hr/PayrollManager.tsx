"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { PayrollRunDto, PayslipNameDto, Serialized } from "@sms/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

import { useFormat } from "@/components/shell/RegionProvider";
import { readApiError } from "@/lib/api-error";

import { NumberInput } from "@/components/ui/number-input";
type Run = Serialized<PayrollRunDto>;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function PayrollManager({
  runs,
  canRun,
  schedules = [],
}: {
  runs: Run[];
  canRun: boolean;
  /** The statutory schedules this school's country files. Empty where the
   *  country has no payroll pack — payroll cannot run there at all. */
  schedules?: Array<{ key: string; label: string }>;
}) {
  // The SCHOOL's currency, not the platform's. `money` from `@/lib/format`
  // defaults to `PLATFORM_REGION.currency`, so this rendered in naira whatever
  // the school bills in — the region rides the session and `useFormat()` is how
  // a client island reaches it.
  const { money } = useFormat();
  const router = useRouter();
  const now = new Date();
  const [year, setYear] = React.useState(String(now.getUTCFullYear()));
  const [month, setMonth] = React.useState(String(now.getUTCMonth() + 1));
  const [runType, setRunType] = React.useState("MONTHLY");
  const [bonusPct, setBonusPct] = React.useState("50");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);

  const call = async (path: string, body: unknown, key: string) => {
    setBusy(key);
    setMsg(null);
    const res = await fetch(`/api/sms/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    setBusy(null);
    if (res.ok) router.refresh();
    else setMsg(await readApiError(res, "A run already exists for that period."));
  };

  return (
    <div className="space-y-4">
      {canRun && (
        <Card>
          <CardHeader><CardTitle className="text-base">Run payroll</CardTitle></CardHeader>
          <CardContent>
            <div className="flex flex-wrap items-end gap-2">
              <div className="space-y-1.5"><Label htmlFor="pr-year">Year</Label><NumberInput id="pr-year" value={year} onChange={(e) => setYear(e.target.value)} className="w-24" /></div>
              <div className="space-y-1.5">
                <Label htmlFor="pr-month">Month</Label>
                <select id="pr-month" value={month} onChange={(e) => setMonth(e.target.value)} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
                  {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pr-type">Type</Label>
                <select id="pr-type" value={runType} onChange={(e) => setRunType(e.target.value)} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
                  <option value="MONTHLY">Monthly</option>
                  <option value="THIRTEENTH">13th month</option>
                  <option value="BONUS">Bonus %</option>
                </select>
              </div>
              {runType === "BONUS" && (
                <div className="space-y-1.5"><Label htmlFor="pr-pct">Bonus %</Label><NumberInput id="pr-pct" min="1" max="1000" value={bonusPct} onChange={(e) => setBonusPct(e.target.value)} className="w-24" /></div>
              )}
              <Button
                disabled={busy === "create"}
                onClick={() =>
                  call(
                    "hr/payroll/runs",
                    {
                      periodYear: parseInt(year, 10),
                      periodMonth: parseInt(month, 10),
                      runType,
                      ...(runType === "BONUS" ? { bonusPercent: parseInt(bonusPct, 10) } : {}),
                    },
                    "create",
                  )
                }
              >
                Generate draft
              </Button>
              {msg && <span className="text-sm text-destructive">{msg}</span>}
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader><CardTitle className="text-base">Payroll runs</CardTitle></CardHeader>
        <CardContent className="p-0">
          {runs.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">No runs yet.</p>
          ) : (
            <table className="w-full text-sm">
              <thead className="border-b border-border text-left text-muted-foreground">
                <tr><th className="px-4 py-2.5 font-medium">Period</th><th className="px-4 py-2.5 font-medium">Staff</th><th className="px-4 py-2.5 font-medium">Gross</th><th className="px-4 py-2.5 font-medium">Net</th><th className="px-4 py-2.5 font-medium">Status</th><th className="px-4 py-2.5 font-medium" /></tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id} className="border-b border-border last:border-0">
                    <td className="px-4 py-2.5">
                      {MONTHS[r.periodMonth - 1]} {r.periodYear}
                      {r.runType === "THIRTEENTH" && <Badge variant="outline" className="ml-2">13th</Badge>}
                      {r.runType === "BONUS" && <Badge variant="outline" className="ml-2">bonus {r.bonusPercent}%</Badge>}
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">{r.payslipCount}</td>
                    <td className="px-4 py-2.5">{money(r.totalGrossMinor)}</td>
                    <td className="px-4 py-2.5">{money(r.totalNetMinor)}</td>
                    <td className="px-4 py-2.5">
                      <Badge variant={r.status === "FINALIZED" ? "default" : "secondary"}>{r.status}</Badge>
                      {/* THE TWO SIGNATURES. Finalising a run is maker-checker —
                          the API refuses a finaliser who raised it — and both
                          halves were recorded and neither was ever shown, so a
                          school could see WHEN a run was signed off and never by
                          whom. Every sibling control names both people. */}
                      <span className="mt-0.5 block text-xs text-muted-foreground">
                        raised by {r.runByName}
                        {r.finalizedByName ? ` · finalised by ${r.finalizedByName}` : ""}
                      </span>
                    </td>
                    <td className="px-4 py-2.5">
                      <span className="flex items-center gap-3">
                        {canRun && r.status === "DRAFT" && (
                          <Button
                            size="sm"
                            disabled={busy === r.id}
                            onClick={() => {
                              // Irreversible, and it is what releases the bank
                              // file. Say what is being signed off, in the
                              // numbers the person is accountable for.
                              const ok = confirm(
                                `Finalize ${MONTHS[r.periodMonth - 1]} ${r.periodYear}?\n\n` +
                                  `${r.payslipCount} staff · net ${money(r.totalNetMinor)}\n\n` +
                                  `This cannot be undone, and it releases the bank payment file.`,
                              );
                              if (ok) void call(`hr/payroll/runs/${r.id}/finalize`, {}, r.id);
                            }}
                          >
                            Finalize
                          </Button>
                        )}
                        {/* FINALIZED only, exactly like the remittances below.
                            The bank file is a payment instruction, and finalize
                            is the second signature — offering it on a draft
                            invited somebody to pay from figures nobody had
                            approved. The server refuses either way; the page
                            should not offer what will be refused. */}
                        {canRun && r.status === "FINALIZED" && (
                          <a className="text-sm text-primary underline" href={`/api/sms/hr/payroll/runs/${r.id}/bank-export`}>Bank export</a>
                        )}
                        {/* THE SCHOOL'S COUNTRY DECIDES WHICH FILINGS EXIST.
                            These were Nigeria's three, fixed: a British school
                            was offered a National Housing Fund export it can
                            never file, and had no National Insurance one at all
                            though its own payslips compute NI. Same rule as the
                            comment above — the page should not offer what the
                            server refuses, and must not hide what it accepts. */}
                        {r.status === "FINALIZED" && <RunPayslips runId={r.id} />}
                        {canRun && r.status === "FINALIZED" && schedules.map((sch) => (
                          <a
                            key={sch.key}
                            className="text-sm text-primary underline"
                            href={`/api/sms/hr/payroll/runs/${r.id}/remittance?type=${sch.key}`}
                          >
                            {sch.label}
                          </a>
                        ))}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/** One person's payslip from a finalised run. HR could download the bank file
 *  and the remittances, and not the slip a leaver or a landlord asks for. Listed
 *  by name only, loaded on request, from a read that decrypts nothing. */
function RunPayslips({ runId }: { runId: string }) {
  const [slips, setSlips] = React.useState<PayslipNameDto[] | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  if (!slips) {
    return (
      <span>
        <button
          type="button"
          className="text-sm text-primary underline"
          onClick={async () => {
            setMsg(null);
            // Names only: the run's own read decrypts every salary in it.
            const res = await fetch(`/api/sms/hr/payroll/runs/${runId}/payslips`);
            if (!res.ok) return setMsg(await readApiError(res));
            setSlips((await res.json()) as PayslipNameDto[]);
          }}
        >
          Payslips
        </button>
        {msg && <span className="ml-2 text-xs text-destructive">{msg}</span>}
      </span>
    );
  }
  if (slips.length === 0) return <span className="text-xs text-muted-foreground">No payslips in this run.</span>;
  return (
    <span className="flex basis-full flex-wrap gap-x-3 gap-y-1">
      {slips.map((p) => (
        <a key={p.userId} className="text-xs text-primary underline" href={`/api/sms/hr/payroll/runs/${runId}/payslips/${p.userId}/pdf`}>
          {p.userName ?? "Staff member"}
        </a>
      ))}
    </span>
  );
}
