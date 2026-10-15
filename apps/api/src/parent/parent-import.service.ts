// =============================================================================
// ParentImportService — parent onboarding, single AND bulk, both maker-checker
// =============================================================================
// Parents get REAL accounts here (they previously could only be linked, never
// created). Approval mints a UNIQUE one-time password (bcrypt-hashed; the
// plaintext is returned ONCE, to the APPROVER, and never stored) with
// passwordChangedAt=null so the parent must set their own at first login —
// identical to the SIS student import. Children are referenced by admission
// number and/or email (or, from the single form, by id) and resolved to
// ParentChild links in-tenant (RLS scopes the lookup; unmatched refs are
// reported, not fatal). Every mutation audit-logged. Cross-tenant -> 404.
//
// SECURITY (finding F2, Claude Security scan 2026-10-14): a ParentChild row is
// an ACCESS GRANT to a child's records, medical included. The single form used
// to create one on the spot, for any address the operator typed, and hand them
// the password — so one office account could mint itself a guardian of any
// pupil. It also "reused" ANY matching account and added the parent role to
// it, staff included, the operator's own among them. Now:
//   1. ONE PROCESS. `createSingle` stages a one-row batch; nothing is created
//      until a DIFFERENT person holding `parent.import.approve` (principal /
//      school_admin, non-elevatable) approves, and only they get the password.
//   2. THE CHECKER SEES THE ROWS. `get(id)` returns a per-row preview computed
//      with the same rule the approval enforces (new / reuse whom / refused).
//   3. REUSE IS NARROW. An existing account is reused only if it is ALREADY a
//      parent and nothing else, and is neither the stager nor the approver
//      (`decideAccount` in ./guardian-reuse). No role is ever added to an existing account — giving a
//      member of staff the parent role is a decision for /admin/roles.
// =============================================================================

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { BULK_IMPORT_MAX_ROWS, SIS_PERMISSIONS, bulkImportTooLarge } from "@sms/types";
import { hashEachWithoutBlocking } from "../foundation/bulk-hash";
import { allocateLoginEmail, schoolSlugOf } from "../foundation/login-email";
import { IS_STUDENT_ROLE_ROW } from "../common/student-scope";
import { decideAccount, matchGuardianAccounts } from "./guardian-reuse";
import { Prisma } from "@sms/db";
import type {
  ParentCredential,
  ParentImportBatchDto,
  ParentImportRow,
  ParentImportRowPreview,
  ParentImportSummary,
} from "@sms/types";
import { MAX_GUARDIANS_PER_STUDENT } from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";

const TEMPLATE_HEADERS = ["name", "contactEmail", "phone", "studentAdmissionNumbers", "studentEmails", "relationship"];

interface BatchRow {
  id: string;
  status: string;
  uploadedById: string;
  reviewedById: string | null;
  rows: unknown;
  summary: unknown;
  reviewNote: string | null;
  createdAt: Date;
}

/** Split a ";"/"," separated cell into trimmed non-empty tokens. */
function tokens(cell: string | null | undefined): string[] {
  if (!cell) return [];
  return cell
    .split(/[;,]/)
    .map((t) => t.trim())
    .filter(Boolean);
}

@Injectable()
export class ParentImportService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  private newSecret(): string {
    return crypto.randomBytes(9).toString("base64url");
  }

  /** Resolve child references (admission numbers + emails) to in-tenant student
   *  ids. Returns the matched ids and how many refs matched nothing. */
  /**
   * Of the given user ids, the ones that actually hold the STUDENT role.
   *
   * ONE query, because the bulk path runs this per row over a file that can be
   * hundreds long.
   */
  private async studentIdsAmong(tx: TenantTx, ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = (await tx.userRole.findMany({
      where: { userId: { in: ids }, ...IS_STUDENT_ROLE_ROW },
      select: { userId: true },
    })) as Array<{ userId: string }>;
    return new Set(rows.map((r) => r.userId));
  }

  private async resolveChildren(
    tx: TenantTx,
    admissionNumbers: string[],
    emails: string[],
  ): Promise<{ studentIds: string[]; unmatched: number }> {
    const ids = new Set<string>();
    let matched = 0;
    if (admissionNumbers.length > 0) {
      const profiles = await tx.studentProfile.findMany({
        where: { admissionNumber: { in: admissionNumbers } },
        select: { studentId: true, admissionNumber: true },
      });
      const byAdm = new Map(profiles.map((pr) => [pr.admissionNumber, pr.studentId]));
      for (const adm of admissionNumbers) {
        const sid = byAdm.get(adm);
        if (sid) { ids.add(sid); matched++; }
      }
    }
    if (emails.length > 0) {
      // A student's `email` is now a GENERATED login the school does not know, so
      // also match on `contactEmail` (a real address, where one was set). Admission
      // number stays the reliable key — see the template.
      const wanted = emails.map((e) => e.toLowerCase());
      const users = await tx.user.findMany({
        where: { OR: [{ email: { in: wanted } }, { contactEmail: { in: wanted } }] },
        select: { id: true, email: true, contactEmail: true },
      });
      const byEmail = new Map<string, string>();
      for (const u of users) {
        byEmail.set(u.email.toLowerCase(), u.id);
        if (u.contactEmail) byEmail.set(u.contactEmail.toLowerCase(), u.id);
      }
      // ONLY A PUPIL. The admission-number branch above reads `studentProfile`,
      // which by construction only exists for a student; this one read `user`
      // and matched ANYBODY in the school — so a staff or guardian address in
      // the `studentEmails` column produced a ParentChild row pointing at a
      // member of staff, and the import reported it as a clean success.
      // Measured live: `{"linked":1,"errors":0,"unmatchedStudents":0}` for a row
      // whose "child" was Demo Teacher.
      const pupils = await this.studentIdsAmong(tx, [...new Set(byEmail.values())]);
      for (const em of emails) {
        const uid = byEmail.get(em.toLowerCase());
        // A non-pupil counts as UNMATCHED, not as a link. That is the honest
        // report — the office asked to attach a guardian to a child and no
        // child of that description was found — and it is what puts the row in
        // front of somebody instead of silently attaching the wrong person.
        if (uid && pupils.has(uid)) { ids.add(uid); matched++; }
      }
    }
    const totalRefs = admissionNumbers.length + emails.length;
    return { studentIds: [...ids], unmatched: totalRefs - matched };
  }

  /**
   * Idempotently create a ParentChild link (unique on parentId+studentId).
   *
   * Bounded by MAX_GUARDIANS_PER_STUDENT like the manual link, and for this path
   * above all: a spreadsheet with a repeated admission number, or a column
   * mapped to the wrong field, is exactly how one pupil ends up with forty
   * adults attached — each of them holding an access grant to that child's
   * records. Nobody re-reads a 900-row import.
   *
   * Throws rather than returning false, because the caller already turns a
   * ConflictException into a per-row error line and carries on with the rest of
   * the file. A silent skip would land in the `linked` count as if nothing had
   * happened, and the office would never learn the link it asked for was not
   * made — which is the same silent-success failure this codebase keeps finding.
   */
  private async link(
    tx: TenantTx,
    schoolId: string,
    parentId: string,
    studentId: string,
    relationship: string | null,
  ): Promise<boolean> {
    // THE BACKSTOP, and it is the KIND of thing being attached, not the count.
    //
    // This method's own comment reasons about "a column mapped to the wrong
    // field" and then bounds only how MANY guardians a pupil may have. The
    // manual link path in LmsService refuses a non-student by name ("X is not a
    // student") and checks the guardian's role too; neither path here did.
    // `parent_child` IS the family-scope access table, so a row in it that is
    // not guardian-of-a-pupil is corrupt authorization data.
    // The name is read LAZILY, only to word a refusal — the happy path of a
    // 900-row import must not pay an extra lookup per row for a message nobody
    // will see.
    if (!(await this.studentIdsAmong(tx, [studentId])).has(studentId)) {
      const who = (await tx.user.findFirst({
        where: { id: studentId },
        select: { name: true },
      })) as { name: string } | null;
      throw new ConflictException(`${who?.name ?? "That person"} is not a student`);
    }

    const existing = (await tx.parentChild.findMany({
      where: { studentId },
      select: { parentId: true },
    })) as Array<{ parentId: string }>;
    if (existing.some((l) => l.parentId === parentId)) return false;
    if (existing.length >= MAX_GUARDIANS_PER_STUDENT) {
      const pupil = (await tx.user.findFirst({
        where: { id: studentId },
        select: { name: true },
      })) as { name: string } | null;
      throw new ConflictException(
        `${pupil?.name ?? "that pupil"} already has the maximum of ${MAX_GUARDIANS_PER_STUDENT} linked guardians`,
      );
    }
    await tx.parentChild.create({ data: { schoolId, parentId, studentId, relationship } });
    return true;
  }

  // ---------------------------------------------------------------------------
  // Single-parent onboarding — STAGED, exactly like a CSV of one row
  // ---------------------------------------------------------------------------
  /**
   * Stage ONE parent for approval. Creates no account and no link, and returns
   * no password: a DIFFERENT holder of `parent.import.approve` reviews the row
   * and approves it, and the one-time password goes to them. See the header.
   * Refuses early what the approval would refuse, so the office hears it now.
   */
  async createSingle(
    p: Principal,
    input: { name: string; email: string; phone?: string | null; studentIds?: string[]; relationship?: string | null },
  ): Promise<ParentImportBatchDto> {
    const email = input.email.trim().toLowerCase();
    const name = input.name.trim();
    if (!email) throw new BadRequestException("email is required");
    if (!name) throw new BadRequestException("name is required");
    const studentIds = [...new Set(input.studentIds ?? [])];

    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      // Every chosen child must be a PUPIL of THIS school (RLS scopes the read,
      // so another school's id is simply not found).
      if (studentIds.length > 0) {
        const pupils = await this.studentIdsAmong(tx, studentIds);
        if (pupils.size !== studentIds.length) {
          throw new BadRequestException("One or more of the chosen children are not pupils of this school");
        }
      }
      const decision = decideAccount((await matchGuardianAccounts(tx, [email])).get(email), p.userId, null);
      if (decision.kind === "REFUSED") throw new ConflictException(`${name}: ${decision.reason}`);

      const row: ParentImportRow = {
        name,
        contactEmail: email,
        phone: input.phone ?? null,
        relationship: input.relationship ?? null,
        studentIds,
      };
      return this.createBatch(tx, p, [row], "parent.onboard.single.stage");
    });
  }

  // ---------------------------------------------------------------------------
  // Bulk upload (maker-checker)
  // ---------------------------------------------------------------------------
  csvTemplate(): string {
    const example = ["Grace Bassey", "grace@example.com", "08010000000", "ADM-001;ADM-014", "", "Mother"];
    return `${TEMPLATE_HEADERS.join(",")}\n${example.join(",")}\n`;
  }

  async stage(p: Principal, rows: ParentImportRow[]): Promise<ParentImportBatchDto> {
    if (rows.length > BULK_IMPORT_MAX_ROWS) throw new BadRequestException(bulkImportTooLarge("parent", rows.length));
    if (!rows.length) throw new BadRequestException("No rows to import");
    // SECURITY: `studentIds` names children by id and is the single form's
    // field, picked from the roster. A CSV references children by admission
    // number or email only; the boundary schema already strips it, and this
    // strips it again so no other caller can smuggle ids in.
    const clean = rows.map(({ studentIds: _ids, ...r }) => r);
    return this.db.runAsTenant(this.ctx(p), (tx) => this.createBatch(tx, p, clean, "parent.import.stage"));
  }

  /** Write a PENDING batch. Shared by the single form and the CSV upload. */
  private async createBatch(
    tx: TenantTx,
    p: Principal,
    rows: ParentImportRow[],
    action: "parent.import.stage" | "parent.onboard.single.stage",
  ): Promise<ParentImportBatchDto> {
    const addresses = rows.map((r) => r.contactEmail.toLowerCase());
    const matches = await matchGuardianAccounts(tx, addresses);
    // A "duplicate" here = a guardian who ALREADY exists (matched by their real
    // address) OR the same address repeated within this file — both REUSE the
    // one account rather than creating a second. Track within-file repeats too,
    // or the preview over-counts "new".
    const seen = new Set<string>();
    let duplicateCount = 0;
    for (const e of addresses) {
      if (matches.has(e) || seen.has(e)) duplicateCount++;
      seen.add(e);
    }
    const summary: ParentImportSummary = {
      total: rows.length,
      newCount: rows.length - duplicateCount,
      duplicateCount,
    };
    const batch = await tx.parentImportBatch.create({
      data: {
        schoolId: p.schoolId,
        status: "PENDING",
        uploadedById: p.userId,
        rows: rows as unknown as Prisma.InputJsonValue,
        summary: summary as unknown as Prisma.InputJsonValue,
      },
    });
    await this.log(tx, p, action, batch.id, { total: rows.length });
    return { ...this.toDto(batch as unknown as BatchRow), uploadedByName: await this.nameOf(tx, p.userId) };
  }

  async list(p: Principal): Promise<ParentImportBatchDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      // Open ones in full, then recent history — see StudentImportService.list.
      const open = await tx.parentImportBatch.findMany({ where: { status: "PENDING" }, orderBy: { createdAt: "asc" }, take: 500 });
      const done = await tx.parentImportBatch.findMany({
        where: { status: { not: "PENDING" } },
        orderBy: { createdAt: "desc" },
        take: 100,
      });
      const rows = [...open, ...done] as unknown as BatchRow[];
      const names = await this.namesOf(tx, rows.map((b) => b.uploadedById));
      return rows.map((b) => ({ ...this.toDto(b), uploadedByName: names.get(b.uploadedById) ?? null }));
    });
  }

  /**
   * One batch. For a PENDING one this carries the per-row PREVIEW — the
   * checker's view of exactly what approving would do, computed with the same
   * `decideAccount` the approval runs. Read as the caller, so "your own
   * account" is said to the person it would be.
   */
  async get(p: Principal, id: string): Promise<ParentImportBatchDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const b = (await tx.parentImportBatch.findFirst({ where: { id } })) as BatchRow | null;
      if (!b) throw new NotFoundException("Import batch not found");
      const dto: ParentImportBatchDto = { ...this.toDto(b), uploadedByName: await this.nameOf(tx, b.uploadedById) };
      if (b.status === "PENDING") {
        dto.preview = await this.preview(tx, (b.rows as ParentImportRow[] | null) ?? [], b.uploadedById, p.userId);
        await this.log(tx, p, "parent.import.preview", id, { rows: dto.preview.length });
      }
      return dto;
    });
  }

  /** The approver's per-row view. A bounded number of queries for any size of file. */
  private async preview(
    tx: TenantTx,
    rows: ParentImportRow[],
    stagerId: string,
    viewerId: string,
  ): Promise<ParentImportRowPreview[]> {
    const matches = await matchGuardianAccounts(tx, rows.map((r) => r.contactEmail));
    const decisions = rows.map((r) => decideAccount(matches.get(r.contactEmail.trim().toLowerCase()), stagerId, viewerId));

    // Children an account being REUSED already has — the approver should see
    // that this is an existing guardian gaining another child.
    const reusedIds = [...new Set(decisions.flatMap((d) => (d.kind === "REUSE" ? [d.account.id] : [])))];
    const existingLinks = reusedIds.length
      ? await tx.parentChild.findMany({
          where: { parentId: { in: reusedIds } },
          select: { parentId: true, student: { select: { name: true } } },
        })
      : [];
    const childrenOf = new Map<string, string[]>();
    for (const l of existingLinks) childrenOf.set(l.parentId, [...(childrenOf.get(l.parentId) ?? []), l.student.name]);

    // Resolve every child reference in three queries, PUPILS ONLY — the same
    // rule `resolveChildren` and `link` apply on approval.
    const adms = [...new Set(rows.flatMap((r) => tokens(r.studentAdmissionNumbers)))];
    const emails = [...new Set(rows.flatMap((r) => tokens(r.studentEmails).map((e) => e.toLowerCase())))];
    const ids = [...new Set(rows.flatMap((r) => r.studentIds ?? []))];
    const profiles = adms.length
      ? await tx.studentProfile.findMany({ where: { admissionNumber: { in: adms } }, select: { studentId: true, admissionNumber: true } })
      : [];
    const byEmailUsers = emails.length
      ? await tx.user.findMany({
          where: { OR: [{ email: { in: emails } }, { contactEmail: { in: emails } }] },
          select: { id: true, email: true, contactEmail: true },
        })
      : [];
    const candidateIds = [...new Set([...profiles.map((x) => x.studentId), ...byEmailUsers.map((u) => u.id), ...ids])];
    const pupils = await this.studentIdsAmong(tx, candidateIds);
    const named = candidateIds.length
      ? await tx.user.findMany({ where: { id: { in: [...pupils] } }, select: { id: true, name: true } })
      : [];
    const nameById = new Map(named.map((u) => [u.id, u.name]));
    const pupilName = (uid: string | undefined) => (uid && pupils.has(uid) ? nameById.get(uid) ?? null : null);
    const byAdm = new Map(profiles.map((x) => [x.admissionNumber, x.studentId]));
    const byEmail = new Map<string, string>();
    for (const u of byEmailUsers) {
      byEmail.set(u.email.toLowerCase(), u.id);
      if (u.contactEmail) byEmail.set(u.contactEmail.toLowerCase(), u.id);
    }

    return rows.map((r, i) => {
      const d = decisions[i];
      const account: ParentImportRowPreview["account"] =
        d.kind === "NEW"
          ? { kind: "NEW" }
          : d.kind === "REFUSED"
            ? { kind: "REFUSED", reason: d.reason }
            : {
                kind: "REUSE",
                name: d.account.name,
                signInId: d.account.email,
                currentChildren: childrenOf.get(d.account.id) ?? [],
              };
      const children = [
        ...tokens(r.studentAdmissionNumbers).map((ref) => ({ ref, studentName: pupilName(byAdm.get(ref)) })),
        ...tokens(r.studentEmails).map((ref) => ({ ref, studentName: pupilName(byEmail.get(ref.toLowerCase())) })),
        ...(r.studentIds ?? []).map((sid) => ({ ref: "chosen on the form", studentName: pupilName(sid) })),
      ];
      return { name: r.name, contactEmail: r.contactEmail, relationship: r.relationship ?? null, account, children };
    });
  }

  /**
   * Approve a PENDING batch — the CHECKER half. Separation of duties: a
   * DIFFERENT person from whoever staged it, holding `parent.import.approve`.
   * Creates parents + links, and returns the one-time passwords to the approver.
   */
  async approve(p: Principal, id: string): Promise<ParentImportBatchDto> {
    // Defence in depth behind the route gate: this is the checker authority.
    if (!p.permissions.includes(SIS_PERMISSIONS.PARENT_IMPORT_APPROVE)) {
      throw new ForbiddenException("Approving parent onboarding needs parent.import.approve (principal or school admin)");
    }
    // PHASE 1 (read tx): validate batch + SoD, load rows.
    const { rows, stagerId } = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const batch = (await tx.parentImportBatch.findFirst({ where: { id } })) as BatchRow | null;
      if (!batch) throw new NotFoundException("Import batch not found");
      if (batch.status !== "PENDING") throw new ConflictException("Batch already decided");
      if (batch.uploadedById === p.userId) {
        throw new ForbiddenException("A different person must approve the import you uploaded");
      }
      return { rows: (batch.rows as ParentImportRow[] | null) ?? [], stagerId: batch.uploadedById };
    });

    // PHASE 2 (outside tx — bcrypt is slow): a UNIQUE password per row.
    // SEQUENTIAL, yielding between hashes — the sibling of the student import,
    // and the same reason: `Promise.all` over bcryptjs starves the event loop
    // for the whole batch. See foundation/bulk-hash.ts.
    const prepared = await hashEachWithoutBlocking(
      rows,
      () => this.newSecret(),
      (row, tempPassword, passwordHash) => ({ row, tempPassword, passwordHash }),
    );
    const credentials: ParentCredential[] = [];

    // PHASE 3 (write tx): claim the batch, then create accounts + links.
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const claimed = await tx.parentImportBatch.updateMany({
        where: { id, status: "PENDING" },
        data: { reviewedById: p.userId },
      });
      if (claimed.count === 0) throw new ConflictException("Batch already decided");
      const parentRole = await tx.role.findFirst({ where: { name: "parent" }, select: { id: true } });
      if (!parentRole) throw new NotFoundException("parent role missing");

      let created = 0;
      let reused = 0;
      let linked = 0;
      let unmatchedStudents = 0;
      const errors: string[] = [];

      const slug = await schoolSlugOf(tx, p.schoolId);
      const issued = new Set<string>();
      for (const { row, tempPassword, passwordHash } of prepared) {
        try {
          const contactEmail = row.contactEmail.trim().toLowerCase();
          // The SAME decision the approver was shown, re-taken inside the write
          // (a preview is a snapshot, not a reservation). Read per row, so a
          // guardian created by an EARLIER row of this file is found and reused.
          const decision = decideAccount(
            (await matchGuardianAccounts(tx, [contactEmail])).get(contactEmail),
            stagerId,
            p.userId,
          );
          if (decision.kind === "REFUSED") {
            errors.push(`${row.name}: ${decision.reason}`);
            continue;
          }
          let parentId: string;
          if (decision.kind === "NEW") {
            // New guardian: GENERATED login identifier, real address in
            // contactEmail. AUTO-SUFFIX like bulk student import — two unrelated
            // families sharing a name (different contactEmail, so no match above)
            // is common on a roll, and refusing one row would force a re-upload.
            // So a parent with children at two schools imports at both.
            const loginEmail = await allocateLoginEmail(tx, row.name.trim(), slug, {
              taken: issued,
              autoSuffix: true,
            });
            const parent = await tx.user.create({
              data: {
                schoolId: p.schoolId,
                email: loginEmail,
                contactEmail,
                loginEmailGenerated: true,
                name: row.name.trim(),
                passwordHash,
                passwordChangedAt: null,
              },
              select: { id: true },
            });
            await tx.userRole.create({ data: { schoolId: p.schoolId, userId: parent.id, roleId: parentRole.id } });
            credentials.push({ name: row.name.trim(), email: loginEmail, tempPassword });
            parentId = parent.id;
            created++;
          } else {
            // Already a parent and nothing else (decideAccount). NO role is
            // added to an existing account, ever.
            parentId = decision.account.id;
            reused++;
          }

          const { studentIds, unmatched } = await this.resolveChildren(
            tx,
            tokens(row.studentAdmissionNumbers),
            tokens(row.studentEmails),
          );
          unmatchedStudents += unmatched;
          // Children picked on the single form, by id. `link` refuses anybody
          // who is not a pupil of this school.
          const all = [...new Set([...studentIds, ...(row.studentIds ?? [])])];
          for (const sid of all) {
            if (await this.link(tx, p.schoolId, parentId, sid, row.relationship ?? null)) linked++;
          }
        } catch (err) {
          // A same-name clash (ConflictException) or a cross-school address
          // collision (P2002) surfaces here as an actionable per-row error.
          const msg =
            err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002"
              ? "that email already belongs to an account on the platform — use a different address for this school"
              : err instanceof ConflictException
                ? err.message
                : String(err).slice(0, 80);
          errors.push(`${row.name}: ${msg}`);
        }
      }

      const summary: ParentImportSummary = {
        total: prepared.length,
        newCount: created,
        duplicateCount: reused,
        created,
        reused,
        linked,
        unmatchedStudents,
        errors: errors.length,
      };
      const updated = await tx.parentImportBatch.update({
        where: { id },
        data: { status: "APPROVED", reviewedById: p.userId, summary: summary as unknown as Prisma.InputJsonValue },
      });
      await this.log(tx, p, "parent.import.approve", id, { created, reused, linked, unmatchedStudents, errors: errors.length });
      return {
        ...this.toDto(updated as unknown as BatchRow),
        uploadedByName: await this.nameOf(tx, stagerId),
        credentials,
        // REPORT WHAT WAS NOT DONE — the count alone sent nobody to the row.
        rowErrors: errors,
      };
    });
  }

  /**
   * Reject a PENDING batch. An approver may reject anyone's; whoever staged it
   * may WITHDRAW their own (a mistake should not wait for a senior to clear it).
   */
  async reject(p: Principal, id: string, note?: string): Promise<ParentImportBatchDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const batch = (await tx.parentImportBatch.findFirst({ where: { id } })) as BatchRow | null;
      if (!batch) throw new NotFoundException("Import batch not found");
      if (batch.status !== "PENDING") throw new ConflictException("Batch already decided");
      const approver = p.permissions.includes(SIS_PERMISSIONS.PARENT_IMPORT_APPROVE);
      if (!approver && batch.uploadedById !== p.userId) {
        throw new ForbiddenException("Only an approver can reject somebody else's batch — you may withdraw your own");
      }
      const claimed = await tx.parentImportBatch.updateMany({
        where: { id, status: "PENDING" },
        data: { status: "REJECTED", reviewedById: p.userId, reviewNote: note ?? null },
      });
      if (claimed.count === 0) throw new ConflictException("Batch already decided");
      const updated = (await tx.parentImportBatch.findFirst({ where: { id } })) as BatchRow;
      await this.log(tx, p, "parent.import.reject", id, { withdrawn: batch.uploadedById === p.userId });
      return { ...this.toDto(updated), uploadedByName: await this.nameOf(tx, batch.uploadedById) };
    });
  }

  // --- helpers ---------------------------------------------------------------
  private toDto(b: BatchRow): ParentImportBatchDto {
    const rows = (b.rows as ParentImportRow[] | null) ?? [];
    return {
      id: b.id,
      status: b.status,
      uploadedById: b.uploadedById,
      reviewedById: b.reviewedById,
      rowCount: rows.length,
      summary: (b.summary as ParentImportSummary | null) ?? null,
      reviewNote: b.reviewNote,
      createdAt: b.createdAt,
    };
  }

  private async namesOf(tx: TenantTx, ids: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const users = await tx.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  private async nameOf(tx: TenantTx, id: string): Promise<string | null> {
    return (await this.namesOf(tx, [id])).get(id) ?? null;
  }

  private async log(tx: TenantTx, p: Principal, action: string, entityId: string, metadata: Record<string, unknown>) {
    await this.audit.record(
      { actorId: p.userId, action, entity: "parent_import_batch", entityId, schoolId: p.schoolId, metadata },
      tx,
    );
  }
}
