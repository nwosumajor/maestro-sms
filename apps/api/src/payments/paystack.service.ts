// =============================================================================
// PaystackService — shared Paystack client (no SDK; fetch + node:crypto)
// =============================================================================
// The single place that talks to Paystack, used by BOTH parent->school Fees
// payments and school->platform subscription billing. Paystack allows ONE webhook
// URL per account, so the verified event is dispatched by `metadata.kind`
// downstream — this service only initializes transactions and verifies the HMAC.
// Requires PAYSTACK_SECRET_KEY + outbound network; UNSET => callers get a 503 on
// initialize and `verify` returns null (disabled), never a crash.
// =============================================================================

import { providerUnreachable } from "./provider-unreachable";
import { PAYSTACK_CURRENCIES, isIsoDay, paystackCanSettle } from "@sms/types";
import { Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import crypto from "node:crypto";
import { fetchWithTimeout } from "../common/http";

const PAYSTACK = "https://api.paystack.co";

/** One settlement as Paystack reports it — see `listSettlements`. */
export interface PaystackSettlement {
  id: string;
  status: string;
  currency: string;
  settledOn: string | null;
  totalMinor: number | null;
  /** The subaccount it was paid to; null = the platform's own account. */
  subaccountCode: string | null;
}

/** One charge a settlement covered — see `listSettlementTransactions`. */
export interface PaystackSettlementLine {
  reference: string;
  amountMinor: number;
  feeMinor: number;
  currency: string;
  subaccountCode: string | null;
}

/** Bank lists change a few times a year; a settlement form does not warrant a
 *  gateway round trip per render. */
const BANK_CACHE_MS = 60 * 60 * 1000;

/** The slice of a Paystack webhook event we consume. */
/** What a subaccount write came to — see `writeSubaccount`. */
export type SubaccountWrite =
  | { outcome: "ACCEPTED"; subaccountCode: string; bankName: string }
  | { outcome: "REJECTED"; error: string }
  | { outcome: "UNKNOWN"; error: string };

export interface PaystackEvent {
  event: string;
  data: {
    amount: number;
    /** ISO currency of the charge (e.g. "NGN"). */
    currency?: string;
    reference: string;
    metadata?: Record<string, unknown>;
    /** Payment channel — "dedicated_nuban" for virtual-account bank transfers
     *  (those carry NO metadata; the customer code is the mapping key). */
    channel?: string;
    /** Card authorization (present on charge.success) — `authorization_code`
     *  with `reusable: true` enables saved-card recurring charges. */
    authorization?: { authorization_code?: string; reusable?: boolean; last4?: string; card_type?: string };
    customer?: { customer_code?: string; email?: string };
    /** charge.dispute.* events only: `data` is the DISPUTE, not a charge —
     *  `id` is the gateway dispute id, `transaction` the disputed charge
     *  (whose metadata carries our schoolId), `due_at` the evidence deadline,
     *  `resolution` the outcome on charge.dispute.resolve ("declined" = the
     *  dispute was rejected and the merchant keeps the money). */
    id?: number | string;
    status?: string;
    resolution?: string | null;
    category?: string | null;
    due_at?: string | null;
    transaction?: { reference?: string; amount?: number; metadata?: Record<string, unknown> | null };
  };
}

/**
 * A gateway amount is an integer count of minor units. A fractional one is either
 * rejected outright or silently truncated, and truncation is a charge that does
 * not match the invoice. Asserted rather than rounded — rounding at the rail is
 * what overcharged a payer on the M-Pesa rail.
 */
function assertPaystackCurrency(currency: string): string {
  const c = (currency ?? "").toUpperCase();
  if (!paystackCanSettle(c)) {
    // REFUSED, not defaulted. Falling back to the account currency is what
    // charged a Ghanaian parent NGN 5,000 for a GHS 5,000 invoice. Mobile money
    // covers most of the countries this rejects, so the message says so.
    throw new ServiceUnavailableException(
      `Card payments are not available in ${c} — this school's card rail settles ` +
        `${PAYSTACK_CURRENCIES.join(", ")}. Use mobile money, or ask the operator to enable ${c}.`,
    );
  }
  return c;
}

function assertMinorInteger(amountMinor: number, rail: string): number {
  if (!Number.isInteger(amountMinor) || amountMinor < 0) {
    throw new ServiceUnavailableException(`${rail} needs a whole number of minor units`);
  }
  return amountMinor;
}

@Injectable()
export class PaystackService {
  private readonly logger = new Logger("Paystack");
  private readonly bankCache = new Map<string, { at: number; banks: Array<{ code: string; name: string }> }>();
  /** What THIS merchant account can actually charge — see `merchantCurrencies`. */
  private currencyCache: { at: number; currencies: string[] } | null = null;

  isConfigured(): boolean {
    return !!process.env.PAYSTACK_SECRET_KEY;
  }

  private secret(): string {
    const s = process.env.PAYSTACK_SECRET_KEY;
    if (!s) throw new ServiceUnavailableException("Online payments are not configured");
    return s;
  }

  /**
   * Prove the credential actually works — not merely that it is present.
   *
   * A key can be present and useless: a typo, a revoked key, a TEST key in a
   * live deployment, or a key for a different account entirely. Every one of
   * those looks identical to a working setup until a parent tries to pay.
   *
   * `GET /balance` is the right probe: authenticated, read-only, cheap, and it
   * returns the account's CURRENCIES — so this can answer the question that
   * actually matters ("can this account settle what our schools are billed
   * in?") rather than just "did the key authenticate".
   *
   * Never throws. A connectivity check that throws is a check nobody can call
   * from a UI without wrapping it, and the failure IS the answer here.
   */
  async testConnection(): Promise<{ ok: boolean; detail: string; currencies?: string[]; mode?: "test" | "live" }> {
    const key = process.env.PAYSTACK_SECRET_KEY;
    if (!key) return { ok: false, detail: "PAYSTACK_SECRET_KEY is not set." };
    const mode = key.startsWith("sk_live") ? "live" : "test";
    try {
      const res = await fetchWithTimeout(`${PAYSTACK}/balance`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 401) {
        return { ok: false, detail: "Paystack rejected the key (401). It is wrong, revoked, or for another account.", mode };
      }
      if (!res.ok) {
        return { ok: false, detail: `Paystack answered ${res.status}. The key may be valid but the account cannot transact yet.`, mode };
      }
      const body = (await res.json()) as { data?: Array<{ currency?: string }> };
      const currencies = [...new Set((body.data ?? []).map((d) => (d.currency ?? "").toUpperCase()).filter(Boolean))];
      return {
        ok: true,
        mode,
        currencies,
        detail: currencies.length
          ? `Connected. This ${mode} account settles ${currencies.join(", ")}.`
          : `Connected (${mode}), but the account reports no settlement currency yet.`,
      };
    } catch (err) {
      // Timeout or DNS/network — a real answer for an operator staring at a
      // checkout that hangs, and distinct from "the key is wrong".
      return { ok: false, mode, detail: `Could not reach Paystack: ${(err as Error).message}` };
    }
  }

  /** Start a hosted Paystack checkout; returns the authorization URL.
   *  With `subaccount` set, Paystack SPLITS settlement to that subaccount's bank
   *  (parent fees → the school's own account); `bearer` says who pays Paystack's
   *  transaction fee ("subaccount" = the school, on their own collections).
   *  `transactionChargeMinor` is the PLATFORM's flat take on THIS charge (kobo)
   *  — it overrides the subaccount's percentage_charge and is retained by the
   *  main (platform) account before the split settles to the school. */
  async initialize(input: {
    email: string;
    amountMinor: number;
    reference: string;
    metadata: Record<string, unknown>;
    subaccount?: string;
    bearer?: "account" | "subaccount";
    transactionChargeMinor?: number;
    /** ISO 4217. Never defaulted — see the body below. */
    currency: string;
    /** Where Paystack sends the payer after the charge (it appends
     *  ?reference=… — the verify-on-return hook). Falls back to the
     *  dashboard-configured URL when unset. */
    callbackUrl?: string;
  }): Promise<{ authorizationUrl: string }> {
    const secret = this.secret();
    // Built FIRST: the currency and amount checks inside it are refusals of
    // their own, and must never be mistaken for a provider that did not answer.
    const body = JSON.stringify({
      email: input.email,
      amount: assertMinorInteger(input.amountMinor, "Paystack"),
      // NAMED, ALWAYS. Omitting it charges in the ACCOUNT's currency, so a GHS
      // 5,000 invoice became an NGN 5,000 charge — the school underpaid by ~90%
      // with the ledger recording it settled. The caller has already refused a
      // currency this rail cannot settle; this makes sure the rail is told.
      currency: assertPaystackCurrency(input.currency),
      reference: input.reference,
      metadata: input.metadata,
      ...(input.callbackUrl ? { callback_url: input.callbackUrl } : {}),
      ...(input.subaccount ? { subaccount: input.subaccount, bearer: input.bearer ?? "subaccount" } : {}),
      ...(input.subaccount && input.transactionChargeMinor && input.transactionChargeMinor > 0
        ? { transaction_charge: input.transactionChargeMinor }
        : {}),
    });
    let res: Response;
    try {
      res = await fetchWithTimeout(`${PAYSTACK}/transaction/initialize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
        body,
      });
    } catch (err) {
      // No answer: nothing exists at Paystack, so nothing was charged.
      this.logger.warn(`Paystack initialize ${input.reference}: no answer — ${(err as Error).message}`);
      throw providerUnreachable("Paystack", err);
    }
    if (!res.ok) {
      // NAME THE REASON WHEN THE RAIL GIVES ONE. "Payment provider error" sends
      // a parent to the school and the school to support, for a condition
      // somebody can fix in a dashboard in a minute. The one that actually
      // happens: the platform's static currency list says Paystack handles GHS,
      // and this particular MERCHANT ACCOUNT does not.
      //
      //     GHS -> 403 {"message":"Currency not supported by merchant"}
      //
      // Verified live. Nothing else in the flow could tell the difference
      // between that and the gateway being down.
      const detail = await res
        .clone()
        .json()
        .then((j) => (j as { message?: string })?.message ?? "")
        .catch(() => "");
      this.logger.error(`Paystack init failed: ${res.status} ${detail}`);
      if (/currency not supported by merchant/i.test(detail)) {
        throw new ServiceUnavailableException(
          `This Paystack account cannot charge in ${input.currency.toUpperCase()}. Enable that currency on the ` +
            "Paystack dashboard, or collect this payment by mobile money.",
        );
      }
      throw new ServiceUnavailableException(detail ? `Payment provider error: ${detail}` : "Payment provider error");
    }
    const json = (await res.json()) as { data: { authorization_url: string } };
    return { authorizationUrl: json.data.authorization_url };
  }

  /**
   * Charge a SAVED card authorization (auto-renew). Synchronous: Paystack
   * returns the charge outcome directly, and the account webhook ALSO fires —
   * the caller's idempotency-on-reference makes the double delivery safe.
   */
  async chargeAuthorization(input: {
    email: string;
    amountMinor: number;
    reference: string;
    authorizationCode: string;
    metadata: Record<string, unknown>;
    currency: string;
  }): Promise<{ ok: boolean; status?: string }> {
    const secret = this.secret();
    const res = await fetchWithTimeout(`${PAYSTACK}/transaction/charge_authorization`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        email: input.email,
        amount: assertMinorInteger(input.amountMinor, "Paystack"),
        currency: assertPaystackCurrency(input.currency),
        reference: input.reference,
        authorization_code: input.authorizationCode,
        metadata: input.metadata,
      }),
    });
    if (!res.ok) {
      this.logger.warn(`Paystack charge_authorization failed: ${res.status}`);
      return { ok: false, status: String(res.status) };
    }
    const json = (await res.json()) as { data?: { status?: string } };
    return { ok: json.data?.status === "success", status: json.data?.status };
  }

  /**
   * The banks Paystack can actually settle to, for a country.
   *
   * This was a hard-coded list of TEN banks in the web form, which is both stale
   * and a revenue block: Nigeria has ~100 settling institutions and the fintechs
   * a small school is most likely to bank with — Kuda, Opay, Moniepoint, PalmPay
   * — were none of them. A school that cannot find its bank cannot set up direct
   * settlement, and every fee it then collects pools at the platform instead.
   *
   * Cached for an hour: the list changes a few times a year, and a settlement
   * form is not worth a gateway round trip per render.
   */
  async listBanks(country = "nigeria"): Promise<Array<{ code: string; name: string }>> {
    const hit = this.bankCache.get(country);
    if (hit && Date.now() - hit.at < BANK_CACHE_MS) return hit.banks;

    const res = await fetchWithTimeout(`${PAYSTACK}/bank?country=${encodeURIComponent(country)}&perPage=200`, {
      headers: { Authorization: `Bearer ${this.secret()}` },
    });
    if (!res.ok) {
      this.logger.warn(`Paystack bank list failed: ${res.status}`);
      // Serve a stale list rather than an empty picker — an hour-old bank list
      // is correct, and an empty one strands the school for no reason.
      if (hit) return hit.banks;
      throw new ServiceUnavailableException("Could not load the bank list from the payment provider");
    }
    const json = (await res.json()) as { data?: Array<{ code?: string; name?: string }> };
    const banks = (json.data ?? [])
      .filter((b): b is { code: string; name: string } => Boolean(b.code && b.name))
      .map((b) => ({ code: b.code, name: b.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    this.bankCache.set(country, { at: Date.now(), banks });
    return banks;
  }

  /**
   * Resolve a bank account to the NAME it is held in.
   *
   * THE POINT: creating a subaccount does not prove the account belongs to the
   * school — and in Kenya it does not even prove the account EXISTS. Probed
   * against the live API with the obviously-invalid number 0000000000:
   *
   *     NG  400 "Account details are invalid"
   *     GH  400 "Account details are invalid"
   *     KE  201 "Subaccount created"        <- no validation at all
   *
   * So for a Kenyan school this resolve step is not belt-and-braces over the
   * gateway's own checking; it is the ONLY thing between a typed digit and a
   * subaccount that settles every parent's fee into nowhere. A transposed digit that still lands on a valid
   * account at the same bank is accepted silently, and from that moment every
   * parent's fee settles into a stranger's account — permanently, and with the
   * invoice correctly marked PAID at both ends, so nothing in this system ever
   * notices. The only thing that can catch it is a human reading the account
   * name back, which is why this is a separate step the school must confirm.
   *
   * Returns null when the account cannot be resolved, so the caller can say so
   * plainly rather than treating an unverifiable account as verified.
   */
  async resolveAccount(bankCode: string, accountNumber: string): Promise<{ accountName: string } | null> {
    const qs = `account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`;
    const res = await fetchWithTimeout(`${PAYSTACK}/bank/resolve?${qs}`, {
      headers: { Authorization: `Bearer ${this.secret()}` },
    });
    if (!res.ok) {
      // 422 is Paystack's "could not resolve" — a wrong number, not an outage.
      this.logger.warn(`Paystack account resolve failed: ${res.status}`);
      return null;
    }
    const json = (await res.json()) as { data?: { account_name?: string } };
    const accountName = json.data?.account_name?.trim();
    return accountName ? { accountName } : null;
  }

  /**
   * The currencies THIS Paystack account is enabled for.
   *
   * `PAYSTACK_CURRENCIES` says what Paystack the company supports. That is a
   * different question from what a given merchant account may charge, and the
   * platform was using the first as though it answered the second. Verified live
   * against a real key:
   *
   *     NGN  200 accepted
   *     GHS  403 Currency not supported by merchant
   *     KES  403 Currency not supported by merchant
   *     ZAR  403 Currency not supported by merchant
   *     USD  403 Currency not supported by merchant
   *
   * So a Ghanaian school's GHS invoice passed `paystackCanSettle`, was routed
   * here, and the parent met a raw gateway refusal at checkout — while the
   * "use mobile money instead" message, which exists for exactly this, never
   * fired because GHS is in the static list.
   *
   * `/balance` reports one row per enabled currency and is the account's own
   * answer. Cached, because it changes when somebody edits a dashboard, not per
   * request. Returns null when it cannot be determined — the caller then falls
   * back to the static list, which is today's behaviour and cannot regress a
   * working school.
   */
  async merchantCurrencies(): Promise<string[] | null> {
    if (this.currencyCache && Date.now() - this.currencyCache.at < BANK_CACHE_MS) {
      return this.currencyCache.currencies;
    }
    if (!this.isConfigured()) return null;
    try {
      const res = await fetchWithTimeout(`${PAYSTACK}/balance`, { headers: { Authorization: `Bearer ${this.secret()}` } });
      if (!res.ok) {
        this.logger.warn(`Paystack balance read failed: ${res.status}`);
        return this.currencyCache?.currencies ?? null;
      }
      const json = (await res.json()) as { data?: Array<{ currency?: string }> };
      const currencies = [...new Set((json.data ?? []).map((b) => b.currency?.toUpperCase()).filter((c): c is string => !!c))];
      if (currencies.length === 0) return this.currencyCache?.currencies ?? null;
      this.currencyCache = { at: Date.now(), currencies };
      return currencies;
    } catch (err) {
      this.logger.warn(`Paystack balance read failed: ${String(err)}`);
      return this.currencyCache?.currencies ?? null;
    }
  }

  /**
   * Create a settlement SUBACCOUNT (the school's own bank) for split payments.
   *
   * DOES NOT VALIDATE THE ACCOUNT. Nigeria and Ghana reject an invalid number;
   * Kenya accepts one and returns 201 (probed live). Callers must have resolved
   * the account to a name and had a human confirm it FIRST — see
   * `resolveAccount`. No `currency` is sent: probed with and without for Ghana,
   * the response is identical, so it buys nothing and an unproven parameter on
   * a money path is worse than none.
   * The subaccount's own percentage is always ZERO: the platform's cut is the
   * per-charge `transaction_charge` alone (see the body). Returns the subaccount
   * code to stamp on future fee charges.
   */
  async createSubaccount(input: {
    businessName: string;
    bankCode: string;
    accountNumber: string;
    /** OUR change id, stored on the subaccount, so a retry after a lost answer
     *  can FIND the one that was made instead of making a second. */
    changeId: string;
  }): Promise<SubaccountWrite> {
    return this.writeSubaccount("POST", `${PAYSTACK}/subaccount`, input);
  }

  /** Point an EXISTING subaccount at a new bank account — the code, and so every
   *  mapping to it, stays the same. Idempotent: the same values twice are one change. */
  async updateSubaccount(code: string, input: { businessName: string; bankCode: string; accountNumber: string; changeId: string }): Promise<SubaccountWrite> {
    return this.writeSubaccount("PUT", `${PAYSTACK}/subaccount/${encodeURIComponent(code)}`, input);
  }

  /**
   * THREE outcomes, as a refund has, because two were one before: a timeout
   * was "failed", the retry created ANOTHER subaccount, and Paystack held two
   * for one school. ACCEPTED (a code), REJECTED (a 4xx NO — nothing exists),
   * UNKNOWN (no answer, a 5xx, an unreadable body — one MAY exist; find it
   * before creating again).
   */
  private async writeSubaccount(
    method: "POST" | "PUT",
    url: string,
    input: { businessName: string; bankCode: string; accountNumber: string; changeId: string },
  ): Promise<SubaccountWrite> {
    const secret = this.secret();
    const body = JSON.stringify({
      business_name: input.businessName,
      settlement_bank: input.bankCode,
      account_number: input.accountNumber,
      // ZERO, always. The platform's cut is ONE number: the per-charge
      // `transaction_charge` from the operator's take-rate (platform_fee_config).
      // A subaccount percentage was a SECOND source, read from an env var —
      // and Paystack applies it exactly when a charge sends no
      // transaction_charge, i.e. when the operator set the take to zero, so
      // setting the variable would have charged schools a cut nobody chose.
      percentage_charge: 0,
      metadata: JSON.stringify({ changeId: input.changeId }),
    });
    let res: Response;
    try {
      res = await fetchWithTimeout(url, { method, headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body });
    } catch (err) {
      this.logger.warn(`Paystack subaccount ${method}: no answer — ${(err as Error).message}`);
      return { outcome: "UNKNOWN", error: `no answer from Paystack (${(err as Error).message})` };
    }
    type Body = { status?: boolean; message?: string; data?: { subaccount_code?: string; settlement_bank?: string } };
    let json: Body | null;
    try {
      json = (await res.json()) as Body;
    } catch {
      json = null;
    }
    if (res.ok && json?.data?.subaccount_code) {
      return { outcome: "ACCEPTED", subaccountCode: json.data.subaccount_code, bankName: json.data.settlement_bank ?? "" };
    }
    if (res.status >= 400 && res.status < 500) {
      this.logger.warn(`Paystack refused subaccount ${method}: ${res.status} ${json?.message ?? ""}`);
      return { outcome: "REJECTED", error: json?.message ? `Paystack refused it: ${json.message}` : `Paystack refused it (${res.status})` };
    }
    this.logger.error(`Paystack subaccount ${method}: unreadable answer (${res.status})`);
    return { outcome: "UNKNOWN", error: `Paystack answered ${res.status}` };
  }

  /**
   * The subaccount OUR change made, if one exists — by the change id stored in
   * its metadata. For a retry after an UNKNOWN create. null when Paystack could
   * not be asked or not every page read; "NONE" when every page was read.
   */
  async findSubaccountByChange(changeId: string): Promise<{ subaccountCode: string; bankName: string } | "NONE" | null> {
    const secret = this.secret();
    try {
      for (let page = 1; page <= 50; page++) {
        const res = await fetchWithTimeout(`${PAYSTACK}/subaccount?perPage=100&page=${page}`, { headers: { Authorization: `Bearer ${secret}` } });
        if (!res.ok) return null;
        const json = (await res.json()) as { data?: Array<{ subaccount_code?: string; settlement_bank?: string; metadata?: unknown }> };
        const rows = json.data ?? [];
        for (const r of rows) {
          // Paystack returns metadata as an object or as the string it was sent as.
          let md: unknown = r.metadata;
          if (typeof md === "string") {
            try {
              md = JSON.parse(md);
            } catch {
              md = null;
            }
          }
          if ((md as { changeId?: string } | null)?.changeId === changeId && r.subaccount_code) {
            return { subaccountCode: r.subaccount_code, bankName: r.settlement_bank ?? "" };
          }
        }
        if (rows.length < 100) return "NONE";
      }
      return null;
    } catch (err) {
      this.logger.warn(`Paystack subaccount list: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Create a gateway CUSTOMER (required before a dedicated account can be
   * assigned). Returns the customer code — our webhook lookup key.
   */
  async createCustomer(input: { email: string; firstName: string; lastName: string }): Promise<{ customerCode: string }> {
    const secret = this.secret();
    const res = await fetchWithTimeout(`${PAYSTACK}/customer`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email: input.email, first_name: input.firstName, last_name: input.lastName }),
    });
    if (!res.ok) {
      this.logger.error(`Paystack customer create failed: ${res.status}`);
      throw new ServiceUnavailableException("Payment provider error");
    }
    const json = (await res.json()) as { data: { customer_code: string } };
    return { customerCode: json.data.customer_code };
  }

  /**
   * Assign a DEDICATED NUBAN (virtual bank account) to a customer. Transfers
   * to it raise ordinary charge.success webhooks carrying the customer code —
   * no metadata — which is why StudentVirtualAccount maps code -> student.
   * Bank overridable via PAYSTACK_DEDICATED_BANK (default wema-bank).
   */
  async createDedicatedAccount(customerCode: string, subaccount: string | null): Promise<{ accountNumber: string; bankName: string }> {
    const secret = this.secret();
    const res = await fetchWithTimeout(`${PAYSTACK}/dedicated_account`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        customer: customerCode,
        preferred_bank: process.env.PAYSTACK_DEDICATED_BANK ?? "wema-bank",
        // Transfers into this account are split to the school's subaccount.
        ...(subaccount ? { subaccount } : {}),
      }),
    });
    if (!res.ok) {
      this.logger.error(`Paystack dedicated account create failed: ${res.status}`);
      throw new ServiceUnavailableException("Payment provider error");
    }
    const json = (await res.json()) as { data: { account_number: string; bank: { name: string } } };
    return { accountNumber: json.data.account_number, bankName: json.data.bank.name };
  }

  /**
   * Verify a transaction DIRECTLY against the gateway (the lost-webhook
   * recovery path: called when a payer returns from checkout, and by the
   * reconciliation sweep). Returns the settled charge's facts, or null when
   * unconfigured / not found / not successful — never throws.
   */
  async verifyTransaction(reference: string): Promise<{
    status: string;
    amountMinor: number;
    /** What the payer was ACTUALLY charged in — checked against the invoice
     *  before settlement posts anything. */
    currency: string;
    metadata: Record<string, unknown>;
  } | null> {
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) return null;
    try {
      const res = await fetchWithTimeout(`${PAYSTACK}/transaction/verify/${encodeURIComponent(reference)}`, {
        headers: { Authorization: `Bearer ${secret}` },
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        data?: { status?: string; amount?: number; currency?: string; metadata?: Record<string, unknown> | null };
      };
      if (!json.data?.status) return null;
      return {
        status: json.data.status,
        amountMinor: json.data.amount ?? 0,
        currency: (json.data.currency ?? "").toUpperCase(),
        metadata: json.data.metadata ?? {},
      };
    } catch (err) {
      this.logger.warn(`Paystack verify error (${reference}): ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * List successful transactions since `from` (reconciliation sweep). Pages
   * through the gateway's history up to `maxPages` × 100 rows. Best-effort:
   * returns what it could fetch, never throws.
   */
  async listSuccessfulTransactions(
    from: Date,
    maxPages = 10,
  ): Promise<Array<{ reference: string; amountMinor: number; currency: string; metadata: Record<string, unknown> }>> {
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) return [];
    const out: Array<{ reference: string; amountMinor: number; currency: string; metadata: Record<string, unknown> }> = [];
    try {
      for (let page = 1; page <= maxPages; page++) {
        const url = `${PAYSTACK}/transaction?status=success&perPage=100&page=${page}&from=${encodeURIComponent(from.toISOString())}`;
        const res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${secret}` } });
        if (!res.ok) break;
        const json = (await res.json()) as {
          data?: Array<{ reference?: string; amount?: number; currency?: string; metadata?: Record<string, unknown> | null }>;
        };
        const rows = json.data ?? [];
        for (const r of rows) {
          if (r.reference)
            out.push({
              reference: r.reference,
              amountMinor: r.amount ?? 0,
              // Reconciliation posts against an invoice, so it must know what the
              // payer was charged IN — not assume the account default.
              currency: (r.currency ?? "").toUpperCase(),
              metadata: r.metadata ?? {},
            });
        }
        if (rows.length < 100) break;
      }
    } catch (err) {
      this.logger.warn(`Paystack transaction list error: ${(err as Error).message}`);
    }
    return out;
  }

  /**
   * SETTLEMENTS paid out in a window (finance stage 7c): Paystack's own record of
   * what it paid, to whom. Read as documented — `id`, `status`, `currency`,
   * `total_amount`, `settlement_date` and the `subaccount` it was paid to (null
   * for the platform's own account).
   *
   * NOT YET EXERCISED AGAINST A SANDBOX, so it is read defensively: a field that
   * is absent is null, never guessed. Nothing here decides which school a
   * settlement belongs to — the caller proves that from OUR records.
   *
   * `complete` is false when a page could not be read or the page cap was
   * reached: what was returned is then a FLOOR, and the caller must say so.
   */
  async listSettlements(input: { from: Date; to: Date; maxPages?: number }): Promise<{ settlements: PaystackSettlement[]; complete: boolean }> {
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) return { settlements: [], complete: false };
    const out: PaystackSettlement[] = [];
    const maxPages = input.maxPages ?? 50;
    try {
      for (let page = 1; page <= maxPages; page++) {
        const url = `${PAYSTACK}/settlement?perPage=100&page=${page}&from=${encodeURIComponent(input.from.toISOString())}&to=${encodeURIComponent(input.to.toISOString())}`;
        const res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${secret}` } });
        if (!res.ok) return { settlements: out, complete: false };
        const json = (await res.json()) as { data?: Array<Record<string, unknown>> };
        const rows = json.data ?? [];
        for (const r of rows) {
          const id = r.id;
          if (id === undefined || id === null) continue;
          const sub = r.subaccount as { subaccount_code?: unknown } | string | null | undefined;
          const day = typeof r.settlement_date === "string" ? r.settlement_date.slice(0, 10) : null;
          out.push({
            id: String(id),
            status: String(r.status ?? ""),
            currency: String(r.currency ?? "").toUpperCase(),
            settledOn: day && isIsoDay(day) ? day : null,
            totalMinor: typeof r.total_amount === "number" ? r.total_amount : null,
            subaccountCode: typeof sub === "string" ? sub : typeof sub?.subaccount_code === "string" ? sub.subaccount_code : null,
          });
        }
        if (rows.length < 100) return { settlements: out, complete: true };
      }
      return { settlements: out, complete: false };
    } catch (err) {
      this.logger.warn(`Paystack settlement list: ${(err as Error).message}`);
      return { settlements: out, complete: false };
    }
  }

  /**
   * The CHARGES one settlement covered — `reference`, `amount`, `fees`,
   * `currency`, and the `subaccount` each was split to, when Paystack says.
   * `complete` false: some lines could not be read, and the settlement must
   * not be recorded as if it were whole.
   */
  async listSettlementTransactions(settlementId: string, maxPages = 200): Promise<{ lines: PaystackSettlementLine[]; complete: boolean }> {
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) return { lines: [], complete: false };
    const out: PaystackSettlementLine[] = [];
    try {
      for (let page = 1; page <= maxPages; page++) {
        const res = await fetchWithTimeout(`${PAYSTACK}/settlement/${encodeURIComponent(settlementId)}/transactions?perPage=100&page=${page}`, {
          headers: { Authorization: `Bearer ${secret}` },
        });
        if (!res.ok) return { lines: out, complete: false };
        const json = (await res.json()) as { data?: Array<Record<string, unknown>> };
        const rows = json.data ?? [];
        for (const r of rows) {
          if (typeof r.reference !== "string" || typeof r.amount !== "number") return { lines: out, complete: false };
          const sub = r.subaccount as { subaccount_code?: unknown } | string | null | undefined;
          out.push({
            reference: r.reference,
            amountMinor: r.amount,
            feeMinor: typeof r.fees === "number" ? r.fees : 0,
            currency: String(r.currency ?? "").toUpperCase(),
            subaccountCode: typeof sub === "string" ? sub : typeof sub?.subaccount_code === "string" ? sub.subaccount_code : null,
          });
        }
        if (rows.length < 100) return { lines: out, complete: true };
      }
      return { lines: out, complete: false };
    } catch (err) {
      this.logger.warn(`Paystack settlement transactions (${settlementId}): ${(err as Error).message}`);
      return { lines: out, complete: false };
    }
  }

  /**
   * Refund (part of) a settled transaction BACK TO THE INSTRUMENT THAT PAID —
   * keyed on the original transaction reference, so it can never be redirected.
   * `merchantNote` carries OUR refund number: Paystack has no idempotency key, so
   * the note is how an attempt whose answer never arrived is found again.
   *
   * THREE outcomes, because two were one before and that cost money. A timeout
   * was reported as a failure, the approver was told to "return the funds
   * manually", and Paystack — which had received the request — refunded the
   * card as well: the family paid back twice. Now:
   *   ACCEPTED  Paystack took it (`data.id`, `data.status`).
   *   REJECTED  Paystack answered NO (a 4xx with `status: false`): nothing was
   *             created, it is safe to say it failed.
   *   UNKNOWN   no answer, a 5xx, or a body we cannot read: it MAY exist. The
   *             caller keeps it PROCESSING and asks again — never assumes.
   */
  async createRefund(input: {
    transactionReference: string;
    amountMinor: number;
    currency: string;
    merchantNote: string;
  }): Promise<
    | { outcome: "ACCEPTED"; refundId: string; status: string }
    | { outcome: "REJECTED"; error: string }
    | { outcome: "UNKNOWN"; error: string }
  > {
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) return { outcome: "REJECTED", error: "the card provider is not configured" };
    let res: Response;
    try {
      res = await fetchWithTimeout(`${PAYSTACK}/refund`, {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          transaction: input.transactionReference,
          amount: input.amountMinor,
          // Told the currency, always — the rule for every call to a gateway.
          currency: input.currency,
          merchant_note: input.merchantNote,
        }),
      });
    } catch (err) {
      this.logger.warn(`Paystack refund: no answer for ${input.merchantNote} — ${(err as Error).message}`);
      return { outcome: "UNKNOWN", error: (err as Error).message };
    }
    type RefundBody = { status?: boolean; message?: string; data?: { id?: number | string; status?: string } };
    let body: RefundBody | null;
    try {
      body = (await res.json()) as RefundBody;
    } catch {
      body = null;
    }
    if (res.ok && body?.status === true && body.data?.id !== undefined && body.data?.id !== null) {
      return { outcome: "ACCEPTED", refundId: String(body.data.id), status: String(body.data.status ?? "pending") };
    }
    if (res.status >= 400 && res.status < 500 && body?.status === false) {
      this.logger.warn(`Paystack refused refund ${input.merchantNote}: ${res.status} ${body.message ?? ""}`);
      return { outcome: "REJECTED", error: body.message ?? `provider ${res.status}` };
    }
    this.logger.error(`Paystack refund ${input.merchantNote}: unreadable answer (${res.status})`);
    return { outcome: "UNKNOWN", error: `provider ${res.status}` };
  }

  /** One refund's state by its id: `pending`, `processing`, `processed`,
   *  `failed` — or null when Paystack could not be asked (ask again later). */
  async fetchRefund(refundId: string): Promise<{ status: string; amountMinor: number } | null> {
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) return null;
    try {
      const res = await fetchWithTimeout(`${PAYSTACK}/refund/${encodeURIComponent(refundId)}`, {
        headers: { Authorization: `Bearer ${secret}` },
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { data?: { status?: string; amount?: number } };
      if (!json.data?.status) return null;
      return { status: String(json.data.status), amountMinor: Number(json.data.amount ?? 0) };
    } catch (err) {
      this.logger.warn(`Paystack refund lookup ${refundId}: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Find OUR refund among the account's refunds since `since`, by the note we
   * sent (our refund number). For an attempt whose answer never arrived:
   *   a match  -> it exists; adopt its id and state;
   *   "NONE"   -> every page was read and it is not there;
   *   null     -> Paystack could not be asked, or not every page could be read
   *               — which says nothing either way.
   */
  async findRefundByNote(input: { merchantNote: string; since: Date }): Promise<
    { refundId: string; status: string; amountMinor: number } | "NONE" | null
  > {
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) return null;
    const from = input.since.toISOString();
    try {
      for (let page = 1; page <= 20; page++) {
        const res = await fetchWithTimeout(
          `${PAYSTACK}/refund?from=${encodeURIComponent(from)}&perPage=100&page=${page}`,
          { headers: { Authorization: `Bearer ${secret}` } },
        );
        if (!res.ok) return null;
        const json = (await res.json()) as { data?: Array<{ id?: number | string; status?: string; amount?: number; merchant_note?: string | null }> };
        const rows = json.data ?? [];
        const hit = rows.find((r) => (r.merchant_note ?? "") === input.merchantNote);
        if (hit && hit.id !== undefined && hit.id !== null) {
          return { refundId: String(hit.id), status: String(hit.status ?? "pending"), amountMinor: Number(hit.amount ?? 0) };
        }
        if (rows.length < 100) return "NONE";
      }
      // Twenty full pages and still more: do not claim it is absent.
      return null;
    } catch (err) {
      this.logger.warn(`Paystack refund list: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Verify a webhook's HMAC-SHA512 signature against the raw body. Returns the
   * parsed event, or null when the gateway is disabled / there is no body.
   * THROWS on a present-but-bad signature.
   */
  verify(rawBody: Buffer | undefined, signature: string | undefined): PaystackEvent | null {
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret || !rawBody) return null; // disabled / nothing to verify
    const hash = crypto.createHmac("sha512", secret).update(rawBody).digest("hex");
    // Constant-time compare so a bad signature can't be brute-forced via timing.
    const expected = Buffer.from(hash);
    const got = signature ? Buffer.from(signature) : Buffer.alloc(0);
    if (expected.length !== got.length || !crypto.timingSafeEqual(expected, got)) {
      throw new UnauthorizedException("Bad signature");
    }
    return JSON.parse(rawBody.toString("utf8")) as PaystackEvent;
  }
}
