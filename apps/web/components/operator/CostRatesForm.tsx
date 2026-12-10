"use client";

// Operator: the platform's OWN unit costs — what a provider charges per
// message, per gigabyte and per month, and what a gateway keeps of a charge.
// The finance page multiplies recorded usage by these; the platform cannot know
// them, so until they are saved every cost on the page is zero and says so.
//
// Typed in MAJOR units of the currency named on each field and stored in minor
// units, scaled by the currency (`minorUnits`) and never by a constant.
// Step-up gated PUT, audited server-side — the same posture as pricing.

import { CURRENCIES, formatMoney, minorUnits, type PlatformCostRatesDto, type Serialized } from "@sms/types";
import * as React from "react";
import { useRouter } from "next/navigation";
import { sendWithStepUp } from "@/lib/stepup";
import { readApiError } from "@/lib/api-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

import { NumberInput } from "@/components/ui/number-input";
const toMajor = (minor: number | null, currency: string): string => (minor == null ? "" : String(minor / minorUnits(currency)));
/** null = the field does not hold an amount. An EMPTY field is zero. */
const toMinor = (major: string, currency: string): number | null => {
  if (major.trim() === "") return 0;
  const n = Number(major);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * minorUnits(currency)) : null;
};

type FeeRow = { currency: string; percent: string; flat: string; cap: string };

export function CostRatesForm({ initial }: { initial: Serialized<PlatformCostRatesDto> }) {
  const router = useRouter();
  const home = initial.currency;
  const [sms, setSms] = React.useState(toMajor(initial.smsPer1000Minor, home));
  const [whatsapp, setWhatsapp] = React.useState(toMajor(initial.whatsappPer1000Minor, home));
  const [email, setEmail] = React.useState(toMajor(initial.emailPer1000Minor, home));
  const [storage, setStorage] = React.useState(toMajor(initial.storagePerGbMonthMinor, home));
  const [infra, setInfra] = React.useState(toMajor(initial.infraMonthlyMinor, home));
  const [fees, setFees] = React.useState<FeeRow[]>(
    initial.gatewayFees.map((g) => ({
      currency: g.currency,
      // Basis points shown as a percentage: 150 bp is typed as 1.5.
      percent: String(g.percentBp / 100),
      flat: toMajor(g.flatMinor, g.currency),
      cap: g.capMinor == null ? "" : toMajor(g.capMinor, g.currency),
    })),
  );
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<{ ok: boolean; text: string } | null>(null);

  const unused = Object.values(CURRENCIES).filter((c) => !fees.some((f) => f.currency === c));
  const setFee = (i: number, patch: Partial<FeeRow>) => setFees(fees.map((f, j) => (j === i ? { ...f, ...patch } : f)));

  const save = async () => {
    setMsg(null);
    const amounts = {
      smsPer1000Minor: toMinor(sms, home),
      whatsappPer1000Minor: toMinor(whatsapp, home),
      emailPer1000Minor: toMinor(email, home),
      storagePerGbMonthMinor: toMinor(storage, home),
      infraMonthlyMinor: toMinor(infra, home),
    };
    if (Object.values(amounts).some((v) => v === null)) {
      setMsg({ ok: false, text: "Every cost must be a number, zero or more." });
      return;
    }
    const gatewayFees = [];
    for (const f of fees) {
      const pct = f.percent.trim() === "" ? 0 : Number(f.percent);
      const flatMinor = toMinor(f.flat, f.currency);
      const capMinor = f.cap.trim() === "" ? null : toMinor(f.cap, f.currency);
      if (!Number.isFinite(pct) || pct < 0 || pct > 10 || flatMinor === null || (f.cap.trim() !== "" && capMinor === null)) {
        setMsg({ ok: false, text: `${f.currency}: the percentage must be between 0 and 10, and the amounts numbers of zero or more.` });
        return;
      }
      gatewayFees.push({ currency: f.currency, percentBp: Math.round(pct * 100), flatMinor, capMinor });
    }
    setBusy(true);
    const res = await sendWithStepUp("PUT", "operator/finance/rates", { ...amounts, gatewayFees });
    setBusy(false);
    if (!res.ok) {
      setMsg({ ok: false, text: await readApiError(res) });
      return;
    }
    setMsg({
      ok: true,
      text: "Saved. These apply to the running month and every later one — press Recalculate now to see them; months already closed keep the rates they closed with.",
    });
    router.refresh();
  };

  const field = (id: string, label: string, value: string, set: (v: string) => void, hint: string) => (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <NumberInput decimals={2} id={id} className="tnum w-36" value={value} onChange={(e) => set(e.target.value)} />
      <p className="max-w-[11rem] text-xs text-muted-foreground">{hint}</p>
    </div>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">What it costs you</CardTitle>
        <CardDescription>
          Your own supplier prices, in {home}. The platform records how much each school uses and cannot know what you
          are charged for it, so a cost left at zero is counted as zero. Convert a bill in another currency yourself
          before typing it in — nothing here applies an exchange rate. Step-up required.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="flex flex-wrap items-start gap-4">
          {field("cr-sms", `SMS, per 1,000 (${home})`, sms, setSms, "What your SMS provider charges for a thousand messages.")}
          {field("cr-wa", `WhatsApp, per 1,000 (${home})`, whatsapp, setWhatsapp, "Per thousand delivered WhatsApp messages.")}
          {field("cr-email", `Email, per 1,000 (${home})`, email, setEmail, "Per thousand emails sent.")}
          {field("cr-storage", `Storage, per GB a month (${home})`, storage, setStorage, "One gigabyte kept for one month.")}
          {field("cr-infra", `Hosting, per month (${home})`, infra, setInfra, "The whole monthly bill: servers, database, cache, bandwidth. Shared across schools by pupils on roll.")}
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium">Payment gateway fees</p>
          <p className="max-w-3xl text-xs text-muted-foreground">
            What the gateway keeps of each charge on your own account — subscriptions and message-credit bundles — in the
            currency it charged. A parent&apos;s fee payment is not included: the gateway takes that fee from the
            school&apos;s side, and your take-rate arrives net. A currency with no row is counted as costing nothing.
          </p>
          {fees.length === 0 && <p className="text-sm text-muted-foreground">No gateway fee is set for any currency.</p>}
          {fees.map((f, i) => (
            <div key={f.currency} className="flex flex-wrap items-end gap-3">
              <div className="w-14 pb-2 text-sm font-medium">{f.currency}</div>
              <div className="space-y-1.5">
                <Label htmlFor={`cr-pct-${f.currency}`}>Percent (%)</Label>
                <NumberInput decimals={2} id={`cr-pct-${f.currency}`} className="tnum w-24" value={f.percent} onChange={(e) => setFee(i, { percent: e.target.value })} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`cr-flat-${f.currency}`}>Plus flat ({f.currency})</Label>
                <NumberInput decimals={2} id={`cr-flat-${f.currency}`} className="tnum w-28" value={f.flat} onChange={(e) => setFee(i, { flat: e.target.value })} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`cr-cap-${f.currency}`}>Capped at ({f.currency}, blank = no cap)</Label>
                <NumberInput decimals={2} id={`cr-cap-${f.currency}`} className="tnum w-32" value={f.cap} onChange={(e) => setFee(i, { cap: e.target.value })} />
              </div>
              <Button variant="ghost" size="sm" onClick={() => setFees(fees.filter((_, j) => j !== i))}>
                Remove
              </Button>
            </div>
          ))}
          {unused.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <span className="text-xs text-muted-foreground">Add a currency:</span>
              {unused.map((c) => (
                <Button key={c} variant="outline" size="sm" onClick={() => setFees([...fees, { currency: c, percent: "", flat: "", cap: "" }])}>
                  {c}
                </Button>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={busy} onClick={save}>
            {busy ? "Saving…" : "Save costs"}
          </Button>
          <p className="text-xs text-muted-foreground">
            {initial.updatedAt === null
              ? "Never saved — every cost on this page is zero until you do."
              : `Example: 1,000 SMS cost ${formatMoney(toMinor(sms, home) ?? 0, home)}.`}
          </p>
        </div>
        {msg && <p className={`text-sm ${msg.ok ? "text-muted-foreground" : "text-destructive"}`} role="status">{msg.text}</p>}
      </CardContent>
    </Card>
  );
}
