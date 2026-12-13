# Transfer Impact Assessment — MAESTRO-SMS

**Organisation:** MajorGBN Innovations Limited (data controller for its own records; processor for School Data)
**System:** MAESTRO-SMS, https://app.majorgbn.com
**Law:** Nigeria Data Protection Act 2023, Part VIII (cross-border transfers), and the NDPC's implementing guidance
**Version:** 1.0 (draft for legal review) · **Prepared:** 13 December 2026 · **Next review:** on any change of provider or hosting location, and at least every 12 months (by `[December 2027 ●]`)
**Owner:** `[Data Protection Officer — name ●]`

> Items marked `●` need a fact confirmed or a lawyer's decision before this is final.

---

## 1. Why this document exists

The platform's data is stored and processed outside Nigeria. The NDPA allows that only where the data stays adequately protected: either the destination country's law protects it, or appropriate safeguards (such as binding contracts) are in place. This assessment records, for each provider, **what goes where, why, what protects it, what the remaining risk is, and why we accept it**. It is kept on file and produced to the NDPC on request. It is not published.

## 2. The data concerned

| Category | Examples | Sensitivity |
|---|---|---|
| Pupil records (mostly **children**) | Name, class, attendance, grades, report cards, admission documents, behaviour/integrity signals | High |
| Medical and emergency information | Conditions, allergies, emergency contacts | **Sensitive**: encrypted field by field in the database |
| Parent/guardian data | Name, email, phone, links to children, fee payments | Medium |
| Staff data | Employment records, payroll, bank details | **Sensitive**: salaries and bank details encrypted field by field |
| Uploaded files | Birth certificates, assignments, CVs, recordings | High |
| Account and security data | Email, hashed passwords, audit logs | Medium |

Volume: up to `[● number]` schools, about `[● number]` data subjects at the time of writing.

## 3. Where the data goes

| Provider | Role | Location | What it receives |
|---|---|---|---|
| **Contabo GmbH** | Hosts the server: application, database, cache | Germany (EU) `[● confirm in Contabo panel]` | **Everything**, as the live system |
| **Cloudflare, Inc.** | Network tunnel, DNS and edge protection; R2 document and backup storage | Global network; R2 bucket location `[● confirm: automatic, or EU jurisdiction]` | All web traffic **in transit**; uploaded files; encrypted database backups |
| **Backblaze, Inc.** | Second off-site copy | Netherlands, EU (EU Central, eu-central-003), since 13 Dec 2026 | Encrypted database backups; encrypted copies of uploaded files |
| **Resend** | Outbound email | USA | Recipient email address and message content (receipts, notices) |
| **Stripe** | USD card payments (when used) | USA | Payer email, amount, reference |
| Paystack | NGN payments | **Nigeria**: no cross-border transfer | n/a |
| Twilio, Sentry | Not active at the time of writing | n/a | Assess before enabling |

## 4. Assessment by provider

### 4.1 Contabo (Germany): primary hosting
- **Destination law:** EU GDPR, among the strictest data protection regimes; independent regulators and courts; strong rule-of-law protections against arbitrary state access.
- **Contract:** Contabo's data processing agreement under GDPR Art. 28 `[● accepted in customer panel on date]`.
- **Technical measures:** sensitive fields (medical, salary, bank, saved-card tokens) are encrypted with AES-256-GCM under per-school keys derived from a master key that Contabo does not hold; all traffic is encrypted in transit; the server publishes no open ports (traffic arrives only through an outbound Cloudflare tunnel); three-layer tenant isolation.
- **Residual risk:** Contabo staff or a German authority with access to the running server could read non-encrypted fields (names, grades, attendance). Likelihood **low**: a lawful-access demand would go through GDPR-bound EU processes, and Contabo is contractually bound to process only on our instructions.
- **Conclusion:** protection is at least equivalent to the NDPA. **Acceptable.**

### 4.2 Cloudflare (global): network and storage
- **Destination law:** US company with EU and global operations; data in transit may pass through Cloudflare data centres in many countries.
- **Contract:** Cloudflare's DPA (incorporated in its self-serve terms, includes the EU Standard Contractual Clauses) `[● download and file a copy]`.
- **Technical measures:** documents in R2 are encrypted at rest by Cloudflare and are only ever handed to users through short-lived signed links; database backups are encrypted **before** upload with a key only MajorGBN holds.
- **Residual risk, stated plainly:** Cloudflare's proxy terminates TLS at its edge, so page content (including children's data shown on screen) is readable by Cloudflare **in transit** as it passes through. Uploaded files in R2 are readable by Cloudflare. Possible exposure to US government access requests (e.g. FISA 702). Likelihood **low**: Cloudflare publishes a transparency report and states it has never handed customer encryption keys or content under such requests; school records are not a typical intelligence target.
- **Conclusion:** **Acceptable** with the DPA in place. Revisit if a school or regulator requires EU-only transit.

### 4.3 Backblaze (Netherlands): second backup copy
- **Destination law:** EU GDPR — the data is stored in Backblaze's EU Central region. Backblaze is a US company, so a US authority could in principle demand data it holds anywhere (e.g. under the CLOUD Act); the encryption below is what makes that demand yield nothing readable.
- **Contract:** Backblaze's DPA (GDPR Art. 28, with the EU Standard Contractual Clauses) `[● accept and file a copy for the EU account]`.
- **Technical measures:** database backups are encrypted with `age` **on our server before upload**; the private key is held offline by MajorGBN and never by Backblaze. Uploaded files are encrypted on the server before upload too (rclone crypt, contents and file names, with a passphrase Backblaze never receives). The storage key cannot delete files, so an intruder cannot destroy the copy.
- **Residual risk:**
  - **Database backups and uploaded-file copies:** effectively nil. Both are encrypted before they leave our server; without our keys the files are unreadable to Backblaze or any authority.
  - **The former US bucket:** copies made before 13 December 2026 (including any unencrypted `documents/` folder) remain in the old US account until it is deleted by hand (action 3) `[● record the deletion date]`.
  - Files a school erases remain in this copy (the copy is add-only by design, to resist ransomware). This must be reconciled with erasure promises (see §6).
- **Conclusion:** **Acceptable.** Residual risk is limited to the former US bucket until it is deleted (action 3).

### 4.4 Resend (USA): email
- **Contract:** Resend's DPA with SCCs `[● accept and file]`.
- **Data:** only what each email needs: recipient address and message (e.g. a receipt naming the child and amount). No medical or payroll data is emailed.
- **Residual risk:** low; message content is limited and transient.
- **Conclusion:** **Acceptable.**

### 4.5 Stripe (USA): USD payments
- **Contract:** Stripe's DPA with SCCs (part of the Stripe Services Agreement) `[● file]`.
- **Data:** payer email, amount, reference; card data is handled by Stripe under PCI DSS and never touches our servers.
- **Conclusion:** **Acceptable.** Used only for USD payments.

## 5. Overall conclusion

With each provider's DPA accepted and the measures above, personal data transferred out of Nigeria receives protection **at least equivalent** to the NDPA. The strongest safeguard is technical: the most sensitive fields, every database backup and every off-site copy of uploaded files are encrypted with keys that no provider holds.

## 6. Actions

| # | Action | Owner | Due |
|---|---|---|---|
| 1 | Accept/download and file each provider's DPA (Contabo, Cloudflare, Backblaze, Resend, Stripe) | `[● DPO]` | `[●]` |
| 2 | Confirm Contabo server location and R2 bucket location; update §3 | `[● DPO]` | `[●]` |
| 3 | ~~Encrypt the nightly document copy~~ and ~~move the second copy to Backblaze EU Central~~ (both done 13 Dec 2026, verified by a backup and a document copy landing in the EU bucket). Remaining: delete the old US bucket, its contents and its server key | `[● DPO]` | `[●]` |
| 4 | Decide and document how a school's erasure request applies to the add-only document copy (e.g. a periodic purge of erased files, stated in the DPA) | `[● DPO + counsel]` | `[●]` |
| 5 | Lawyer to confirm whether NDPC-specific contract clauses are required in addition to the providers' DPAs | Counsel | `[●]` |
| 6 | Re-assess before moving hosting to AWS, and before enabling Twilio or Sentry | `[● DPO]` | Before the change |

## 7. Approval

Assessed by: `[● name, role]` · Date: `[●]`
Reviewed by counsel: `[● name]` · Date: `[●]`
