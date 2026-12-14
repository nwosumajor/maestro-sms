"use client";

import { useChoice } from "@/lib/use-choice";
import * as React from "react";
import { useRouter } from "next/navigation";
import type { EmployeeDto, SalaryChangeDto, Serialized } from "@sms/types";
import { postWithStepUp } from "@/lib/stepup";
import { readApiError } from "@/lib/api-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useFormat } from "@/components/shell/RegionProvider";

import { NumberInput } from "@/components/ui/number-input";
type Employee = Serialized<EmployeeDto>;
type Change = Serialized<SalaryChangeDto>;

const VARIANT: Record<string, "default" | "secondary" | "destructive"> = {
  PENDING: "secondary",
  APPROVED: "default",
  REJECTED: "destructive",
};

export function SalaryChanges({
  employees,
  changes,
  canRequest,
  canApprove,
  userId,
}: {
  employees: Employee[];
  changes: Change[];
  canRequest: boolean;
  canApprove: boolean;
  userId: string;
}) {
  // The SCHOOL's currency, both directions. A salary is the one figure where
  // a hundredfold error is least likely to be questioned before it is paid.
  const { money, minorFrom, shortDate, region, today } = useFormat();
  const router = useRouter();
  const [employeeId, setEmployeeId] = useChoice(employees.map((x) => x.id));
  const [salaryMajor, setSalaryMajor] = React.useState("");
  const [reason, setReason] = React.useState("");
  // WHEN THE RAISE STARTS.
  //
  // `effectiveDate` has always been accepted by the API, stored, and returned in
  // the DTO — and this form could not set one, so every raise raised through the
  // product was immediate and the nightly sweep that exists to put a FUTURE one
  // into force (`applyDueSalaryChanges`, which selects `effectiveDate: { not:
  // null }`) could never find a row. A migration, a sweep and its tests, all for
  // a field no screen could fill in.
  const [effectiveDate, setEffectiveDate] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);

  const request = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!employeeId || !salaryMajor) return;
    setBusy("request");
    setMsg(null);
    const res = await postWithStepUp(`hr/salary/employees/${employeeId}/changes`, {
      newSalaryMinor: minorFrom(salaryMajor),
      reason: reason || null,
      effectiveDate: effectiveDate || null,
    });
    setBusy(null);
    if (res.ok) {
      setSalaryMajor(""); setReason(""); setEffectiveDate("");
      setMsg(
        effectiveDate
          ? `Requested — needs a different HR approver, and takes effect on ${effectiveDate}.`
          : "Requested — needs a different HR approver, and takes effect as soon as it is approved.",
      );
      router.refresh();
    }
    else setMsg(await readApiError(res));
  };

  const decide = async (id: string, approve: boolean) => {
    setBusy(id);
    setMsg(null);
    const res = await postWithStepUp(`hr/salary/changes/${id}/decide`, { approve });
    setBusy(null);
    if (res.ok) router.refresh();
    else setMsg(await readApiError(res, "A salary change must be approved by someone other than the requester."));
  };

  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Salary changes (approval + history)</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        {canRequest && (
          <form onSubmit={request} className="flex flex-wrap items-end gap-2">
            <div className="space-y-1.5">
              <Label htmlFor="sc-emp">Employee</Label>
              <select id="sc-emp" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
                {employees.map((emp) => <option key={emp.id} value={emp.id}>{emp.user?.name ?? emp.jobTitle}</option>)}
              </select>
            </div>
            <div className="space-y-1.5"><Label htmlFor="sc-salary">New salary ({region.currency})</Label><NumberInput decimals={2} id="sc-salary" value={salaryMajor} onChange={(e) => setSalaryMajor(e.target.value)} className="w-32" /></div>
            <div className="space-y-1.5">
              <Label htmlFor="sc-effective">Takes effect</Label>
              <Input
                id="sc-effective"
                type="date"
                min={today()}
                value={effectiveDate}
                onChange={(e) => setEffectiveDate(e.target.value)}
                className="w-40"
              />
            </div>
            <div className="space-y-1.5 flex-1 min-w-40"><Label htmlFor="sc-reason">Reason</Label><Input id="sc-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Optional" /></div>
            <Button type="submit" disabled={busy === "request"}>Request change</Button>
          </form>
        )}
        {msg && <p className="text-sm text-muted-foreground">{msg}</p>}

        {changes.length === 0 ? (
          <p className="text-sm text-muted-foreground">No salary changes yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="border-b border-border text-left text-muted-foreground">
              <tr><th className="px-2 py-2 font-medium">Employee</th><th className="px-2 py-2 font-medium">From → To</th><th className="px-2 py-2 font-medium">Takes effect</th><th className="px-2 py-2 font-medium">Status</th><th className="px-2 py-2 font-medium" /></tr>
            </thead>
            <tbody>
              {changes.map((c) => (
                <tr key={c.id} className="border-b border-border last:border-0">
                  <td className="px-2 py-2">{c.employeeName ?? "—"}</td>
                  <td className="px-2 py-2 text-muted-foreground">{c.oldSalaryMinor != null ? money(c.oldSalaryMinor) : "—"} → {c.newSalaryMinor != null ? money(c.newSalaryMinor) : "—"}</td>
                  {/* THE APPROVER DECIDES A DATE AS WELL AS A FIGURE, and could
                      see neither. "Approved" alone cannot distinguish a raise
                      already in the employee's pay from one that starts in
                      October — which is exactly the state a future date creates
                      and the nightly sweep closes. */}
                  <td className="px-2 py-2 text-muted-foreground">
                    {c.effectiveDate ? shortDate(c.effectiveDate) : "on approval"}
                    {c.status === "APPROVED" && (
                      <span className="ml-1 text-xs">
                        {c.appliedAt ? "· in force" : "· not yet in force"}
                      </span>
                    )}
                  </td>
                  <td className="px-2 py-2"><Badge variant={VARIANT[c.status] ?? "secondary"}>{c.status}</Badge></td>
                  <td className="px-2 py-2">
                    {canApprove && c.status === "PENDING" && c.requestedById !== userId && (
                      <span className="flex gap-2">
                        <Button size="sm" disabled={busy === c.id} onClick={() => decide(c.id, true)}>Approve</Button>
                        <Button size="sm" variant="destructive" disabled={busy === c.id} onClick={() => decide(c.id, false)}>Reject</Button>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </CardContent>
    </Card>
  );
}
