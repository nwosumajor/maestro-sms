"use client";

// =============================================================================
// Every scheme of work the reader may see for a term, with how much is taught.
// =============================================================================
// The review view for a head teacher or principal: a plan could only be opened
// one class-and-subject at a time, so "which subjects are behind?" had no answer
// on any screen. Scoped by the server to what the reader may see.
// =============================================================================

import * as React from "react";
import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { readApiError } from "@/lib/api-error";
import { readJson } from "@/lib/read-json";

type Plan = {
  id: string;
  classId: string;
  className: string;
  subjectName: string;
  progress: { taught: number; total: number; percent: number | null };
};

export function TermPlansCard() {
  const [termName, setTermName] = React.useState<string | null>(null);
  const [plans, setPlans] = React.useState<Plan[] | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  React.useEffect(() => {
    void (async () => {
      const ses = await fetch("/api/sms/academic/sessions");
      if (!ses.ok) return setMsg(await readApiError(ses, "The school calendar could not be loaded."));
      const sessions = (await readJson<Array<{ terms?: Array<{ id: string; name: string; isCurrent?: boolean }> }>>(ses)) ?? [];
      const term = sessions.flatMap((s) => s.terms ?? []).find((t) => t.isCurrent);
      if (!term) return setMsg("No current term is set, so there is no term's plan to show.");
      setTermName(term.name);
      const res = await fetch(`/api/sms/syllabus/term/${term.id}`);
      if (!res.ok) return setMsg(await readApiError(res));
      setPlans((await readJson<Plan[]>(res)) ?? []);
    })();
  }, []);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Schemes of work{termName ? ` — ${termName}` : ""}</CardTitle>
        <CardDescription>How far each plan you can see has been taught this term.</CardDescription>
      </CardHeader>
      <CardContent>
        {msg && <p className="text-sm text-muted-foreground">{msg}</p>}
        {plans?.length === 0 && <p className="text-sm text-muted-foreground">No scheme of work has been written for this term yet.</p>}
        {plans && plans.length > 0 && (
          <ul className="divide-y divide-border text-sm">
            {plans.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <Link href={`/classes/${p.classId}/content`} className="hover:underline">
                  {p.className} · {p.subjectName}
                </Link>
                <span className="tnum text-xs text-muted-foreground">
                  {p.progress.taught} of {p.progress.total} weeks taught{p.progress.percent !== null ? ` (${p.progress.percent}%)` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
