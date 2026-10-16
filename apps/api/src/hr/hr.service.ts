// =============================================================================
// HrService — staff employment records (salary encrypted at rest)
// =============================================================================
import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { SelfProfileDto } from "@sms/types";
import { decryptField, encryptField } from "../foundation/field-crypto";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
} from "../integrity/integrity.foundation";

export interface EmployeeInput {
  jobTitle: string;
  department?: string | null;
  employmentType?: "FULL_TIME" | "PART_TIME" | "CONTRACT";
  startDate: string;
  endDate?: string | null;
  salaryMinor?: number | null;
  status?: string;
  /** Statutory identifiers (PAYE TIN / pension RSA PIN) — encrypted at rest. */
  tin?: string | null;
  rsaPin?: string | null;
  gradeLevel?: string | null;
  /** CREATE only: >0 starts the hire on PROBATION ending N months from start.
   *  Confirmation later flips via the employment maker-checker, never an edit. */
  probationMonths?: number;
  /** Reporting line: line manager's user id (null clears). Cycle-checked. */
  managerId?: string | null;
}

export interface SelfProfileInput {
  phone?: string | null;
  address?: string | null;
  nextOfKin?: string | null;
  nextOfKinPhone?: string | null;
  bankName?: string | null;
  bankAccount?: string | null;
}

/** Every key except the ciphertext ones — enforced in the type, not by hand. */
type WithoutCiphertext<T> = { [K in keyof T as K extends `${string}Enc` ? never : K]: T[K] };

/**
 * Drop every `*Enc` column from a row on its way out.
 *
 * The naming convention IS the marker for "this is ciphertext", so it is also
 * the safest thing to key the rule on: a column added later is covered without
 * anyone editing this file. See `decorate` for what went wrong without it.
 */
function withoutCiphertext<T extends object>(row: T): WithoutCiphertext<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (!k.endsWith("Enc")) out[k] = v;
  }
  // reason: the mapped type above expresses exactly this filter, which the
  // compiler cannot verify through Object.entries.
  return out as WithoutCiphertext<T>;
}

@Injectable()
export class HrService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  async listEmployees(p: Principal) {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      // Most-recently-hired first is the order a register is BUILT in, not the
      // order it is READ in. Nobody opens the staff list to see who joined last;
      // they open it to find one person among all of them, and there was no way
      // to do that except by eye. Sorted by name below, once the names are known
      // — `employee` has no name of its own, it hangs off `user`.
      const employees = await tx.employee.findMany();
      const ids = employees.map((e) => e.userId);
      const users = await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } });
      const byId = new Map(users.map((u) => [u.id, u]));
      employees.sort((a, b) =>
        (byId.get(a.userId)?.name ?? "").localeCompare(byId.get(b.userId)?.name ?? ""),
      );
      // GR#5: the list view DECRYPTS every salary, so the read must be audited
      // exactly like the single-record read. entityId scopes to the school.
      await this.audit.record(
        { actorId: p.userId, action: "hr.employee.list", entity: "employee", entityId: p.schoolId, schoolId: p.schoolId, metadata: { count: employees.length } },
        tx,
      );
      return employees.map((e) => {
        // Exactly the DTO's shape — `{ name, email }`. The `id` is fetched to
        // build the lookup and does not belong on the wire; leaving it on made
        // this read disagree with the single one about the same field.
        const u = byId.get(e.userId);
        return {
          ...this.decorate(e, p.schoolId),
          user: u ? { name: u.name, email: u.email } : null,
        };
      });
    });
  }

  async getEmployee(p: Principal, userId: string) {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const e = await tx.employee.findFirst({ where: { userId } });
      if (!e) throw new NotFoundException("Employee not found");
      await this.audit.record(
        { actorId: p.userId, action: "hr.employee.read", entity: "employee", entityId: e.id, schoolId: p.schoolId },
        tx,
      );
      // `employee` HAS NO NAME OF ITS OWN — it hangs off `user`, exactly as the
      // list read says two methods above. The list joined it and this one did
      // not, so `EmployeeDto.user` was declared, populated on one path and
      // absent on the other. The staff detail page then had no name to show and
      // scavenged one from whichever of five unrelated lists happened to carry a
      // row (checklists, documents, training, appraisals, discipline) — falling
      // back to the literal "Staff member" for anyone with none of them, which
      // is every newly-recorded employee. Found by annotating this handler's
      // return type: the compiler compared what the service returns against
      // what the DTO promises, which is the whole point of the type spine.
      const user = await tx.user.findFirst({
        where: { id: userId },
        select: { name: true, email: true },
      });
      return { ...this.decorate(e, p.schoolId), user: user ?? null };
    });
  }

  async upsertEmployee(p: Principal, userId: string, input: EmployeeInput) {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const user = await tx.user.findFirst({ where: { id: userId }, select: { id: true } });
      if (!user) throw new NotFoundException("User not found");
      // SECURITY (finding F69): nobody writes their OWN employment record — the
      // same rule staff attendance's `mark()` already applies. It sets the
      // starting salary on create and status, title and dates on update.
      if (userId === p.userId) {
        throw new ForbiddenException("You cannot edit your own employment record — another member of HR must");
      }
      const existing = await tx.employee.findFirst({
        where: { userId },
        select: { id: true, status: true, jobTitle: true, gradeLevel: true, endDate: true },
      });
      // ON AN EXISTING RECORD, THE TWO-PERSON FIELDS DO NOT MOVE HERE. Title,
      // grade and contract end date change through EmploymentService
      // (promotion / renewal, a second approver); EXITED is reached — and left —
      // only through ExitService, which settles final pay and ends access. This
      // upsert used to apply all of them, and DEFAULTED status to ACTIVE on
      // every update, so one hr.write holder could reverse an approved exit
      // (back on payroll) or promote anybody, themselves included.
      if (existing) {
        const sameDay = (a: Date | null, b: string | null | undefined) =>
          (a ? a.toISOString().slice(0, 10) : null) === (b ? new Date(b).toISOString().slice(0, 10) : null);
        if (input.jobTitle !== undefined && input.jobTitle.trim() !== (existing.jobTitle ?? "").trim()) {
          throw new BadRequestException("A job title changes through a promotion (Employment changes), which a second person approves");
        }
        if (input.gradeLevel !== undefined && (input.gradeLevel ?? "").trim() !== (existing.gradeLevel ?? "").trim()) {
          throw new BadRequestException("A grade level changes through a promotion (Employment changes), which a second person approves");
        }
        if (input.endDate !== undefined && !sameDay(existing.endDate, input.endDate)) {
          throw new BadRequestException("A contract end date changes through a renewal (Employment changes), which a second person approves");
        }
        if (input.status !== undefined && input.status !== existing.status && (input.status === "EXITED" || existing.status === "EXITED")) {
          throw new BadRequestException(
            existing.status === "EXITED"
              ? "An exited employee cannot be made active here — the exit was approved by two people"
              : "Ending employment goes through Exits (initiate, then a different person approves), which settles final pay and ends access",
          );
        }
      }
      // Reporting-line guard: manager must be a different, recorded employee and
      // the chain above them must never loop back here (walk up, max 20 hops).
      if (input.managerId) {
        if (input.managerId === userId) throw new BadRequestException("An employee cannot be their own manager");
        let cursor: string | null = input.managerId;
        for (let hops = 0; cursor && hops < 20; hops++) {
          const m: { managerId: string | null } | null = await tx.employee.findFirst({
            where: { userId: cursor },
            select: { managerId: true },
          });
          if (!m) {
            if (hops === 0) throw new NotFoundException("The selected manager has no employment record");
            break;
          }
          if (m.managerId === userId) throw new BadRequestException("That reporting line would create a cycle");
          cursor = m.managerId;
        }
      }
      // Salary is set ONLY at create. Changing an existing employee's salary must
      // go through the maker-checker SalaryService (request → approve → history),
      // so upsert never silently moves pay. salaryMinor on an update is ignored.
      const initialSalaryEnc =
        input.salaryMinor === undefined || input.salaryMinor === null
          ? null
          : encryptField(String(input.salaryMinor), p.schoolId);
      const common = {
        jobTitle: input.jobTitle,
        department: input.department ?? null,
        employmentType: input.employmentType ?? "FULL_TIME",
        startDate: new Date(input.startDate),
        endDate: input.endDate ? new Date(input.endDate) : null,
        status: input.status ?? existing?.status ?? "ACTIVE",
        // Statutory identifiers: undefined = leave unchanged; ""/null = clear.
        ...(input.tin !== undefined
          ? { tinEnc: input.tin ? encryptField(input.tin.trim(), p.schoolId) : null }
          : {}),
        ...(input.rsaPin !== undefined
          ? { rsaPinEnc: input.rsaPin ? encryptField(input.rsaPin.trim(), p.schoolId) : null }
          : {}),
        ...(input.gradeLevel !== undefined ? { gradeLevel: (input.gradeLevel ?? "").trim() || null } : {}),
        ...(input.managerId !== undefined ? { managerId: input.managerId } : {}),
      };
      const probation =
        typeof input.probationMonths === "number" && input.probationMonths > 0
          ? {
              confirmationStatus: "PROBATION",
              probationEndsAt: new Date(
                new Date(input.startDate).setMonth(new Date(input.startDate).getMonth() + Math.min(24, Math.floor(input.probationMonths))),
              ),
            }
          : {};
      // The UPDATE never carries the two-person fields (checked equal above) —
      // and that also stops a form that omits `endDate` from writing NULL over
      // a contract end date, which `common` did for every inline edit.
      const { jobTitle: _jt, endDate: _ed, gradeLevel: _gl, ...updatable } = common as typeof common & { gradeLevel?: unknown };
      const e = await tx.employee.upsert({
        where: { userId },
        update: updatable, // no salaryEnc — preserve it (changes go via approval)
        create: { schoolId: p.schoolId, userId, ...common, ...probation, salaryEnc: initialSalaryEnc },
      });
      await this.audit.record(
        {
          actorId: p.userId,
          action: "hr.employee.upsert",
          entity: "employee",
          entityId: e.id,
          schoolId: p.schoolId,
          metadata: {
            userId,
            created: !existing,
            ...(existing && existing.status !== e.status ? { statusFrom: existing.status, statusTo: e.status } : {}),
          },
        },
        tx,
      );
      return this.decorate(e, p.schoolId);
    });
  }

  // --- self-service profile (the staff member's OWN record) ------------------
  /** The caller's own employee record with personal fields decrypted for them. */
  async getMyProfile(p: Principal): Promise<SelfProfileDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const e = await tx.employee.findFirst({ where: { userId: p.userId } });
      if (!e) throw new NotFoundException("No employee record — ask HR to create one");
      await this.audit.record(
        { actorId: p.userId, action: "hr.self.read", entity: "employee", entityId: e.id, schoolId: p.schoolId },
        tx,
      );
      return this.selfProfile(e, p.schoolId);
    });
  }

  /** Update ONLY the caller's own personal/bank fields (HR owns employment fields). */
  async updateMyProfile(p: Principal, input: SelfProfileInput): Promise<SelfProfileDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const e = await tx.employee.findFirst({ where: { userId: p.userId }, select: { id: true } });
      if (!e) throw new NotFoundException("No employee record — ask HR to create one");
      const enc = (v: string | null | undefined) =>
        v === undefined ? undefined : v === null || v === "" ? null : encryptField(v, p.schoolId);
      const updated = await tx.employee.update({
        where: { id: e.id },
        data: {
          phoneEnc: enc(input.phone),
          addressEnc: enc(input.address),
          nextOfKinEnc: enc(input.nextOfKin),
          nextOfKinPhoneEnc: enc(input.nextOfKinPhone),
          bankNameEnc: enc(input.bankName),
          bankAccountEnc: enc(input.bankAccount),
        },
      });
      await this.audit.record(
        { actorId: p.userId, action: "hr.self.update", entity: "employee", entityId: e.id, schoolId: p.schoolId, metadata: { bankChanged: input.bankAccount !== undefined } },
        tx,
      );
      return this.selfProfile(updated, p.schoolId);
    });
  }

  // --- NDPR: staff data-subject rights (self-service) ------------------------
  /** Export ALL of the caller's own HR data as a JSON bundle (NDPR access right). */
  async exportMyData(p: Principal): Promise<Record<string, unknown>> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const e = await tx.employee.findFirst({ where: { userId: p.userId } });
      const profile = e ? this.selfProfile(e, p.schoolId) : null;
      const employment = e
        ? { jobTitle: e.jobTitle, department: e.department, employmentType: e.employmentType, startDate: e.startDate, status: e.status, salaryMinor: e.salaryEnc ? Number(decryptField(e.salaryEnc, p.schoolId)) : null }
        : null;
      const [leave, balances, appraisals, training, documents] = await Promise.all([
        tx.leaveRequest.findMany({ where: { userId: p.userId }, orderBy: { createdAt: "desc" } }),
        tx.leaveBalance.findMany({ where: { userId: p.userId } }),
        tx.appraisal.findMany({ where: { userId: p.userId, status: { in: ["SUBMITTED", "ACKNOWLEDGED"] } } }),
        tx.trainingRecord.findMany({ where: { userId: p.userId } }),
        tx.staffDocument.findMany({ where: { userId: p.userId }, select: { kind: true, name: true, expiresAt: true, createdAt: true } }),
      ]);
      // A PAYSLIP THAT DOES NOT SAY WHICH MONTH IT IS FOR IS NOT A RECORD OF
      // ANYTHING.
      //
      // This returned `{grossMinor, netMinor}` and nothing else. Driven on three
      // years of payroll: a member of staff exercising their right of access got
      // THIRTY-SIX indistinguishable objects — two figures each, no period, no
      // date, no run. They cannot tell which month any figure belongs to, cannot
      // check one month against a payslip they hold, and cannot use the export
      // as evidence of anything, which is what an access request is for.
      //
      // The sibling read of the same rows — `PayrollService.myPayslips`, behind
      // the staff self-service screen — has carried the period all along. One of
      // the two was written carefully and the other reduced to its numbers.
      //
      // DEDUCTIONS are included too. They are on the row already, and they are
      // the part of a payslip somebody actually queries: tax, pension, a loan
      // repayment. An export that shows gross and net and omits the difference
      // invites the question it exists to answer.
      //
      // Every payslip, DRAFT runs included, each labelled with its run's status —
      // an export drops nothing silently. A draft is not yet a payment, and
      // saying so is better than omitting the row and leaving a gap in a
      // sequence of months that the reader will notice and cannot explain.
      const slipRows = e ? await tx.payslip.findMany({ where: { userId: p.userId } }) : [];
      const slipRuns = slipRows.length
        ? ((await tx.payrollRun.findMany({
            where: { id: { in: slipRows.map((s) => s.payrollRunId) } },
            select: { id: true, periodYear: true, periodMonth: true, status: true, finalizedAt: true, runType: true },
          })) as Array<{
            id: string;
            periodYear: number;
            periodMonth: number;
            status: string;
            finalizedAt: Date | null;
            runType: string;
          }>)
        : [];
      const runOf = new Map(slipRuns.map((r) => [r.id, r]));
      const money = (v: string | null) => (v ? Number(decryptField(v, p.schoolId)) : null);
      const payslips = slipRows
        .map((s) => {
          const run = runOf.get(s.payrollRunId);
          return {
            periodYear: run?.periodYear ?? null,
            periodMonth: run?.periodMonth ?? null,
            runType: run?.runType ?? null,
            status: run?.status ?? null,
            finalizedAt: run?.finalizedAt ?? null,
            grossMinor: money(s.grossEnc),
            deductionsMinor: money(s.deductionsEnc),
            netMinor: money(s.netEnc),
          };
        })
        // Newest first, the order a person reads their own pay history in.
        .sort((a, b) => (b.periodYear ?? 0) - (a.periodYear ?? 0) || (b.periodMonth ?? 0) - (a.periodMonth ?? 0));
      await this.audit.record(
        { actorId: p.userId, action: "hr.self.export", entity: "user", entityId: p.userId, schoolId: p.schoolId },
        tx,
      );
      return { exportedAt: new Date().toISOString(), employment, profile, leave, balances, payslips, appraisals, training, documents };
    });
  }

  /** Erase the caller's own self-service personal/bank fields (NDPR erasure). The
   *  employment/payroll record itself is retained (statutory). */
  async eraseMyPersonal(p: Principal): Promise<{ erased: boolean }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const e = await tx.employee.findFirst({ where: { userId: p.userId }, select: { id: true } });
      if (!e) throw new NotFoundException("No employee record");
      await tx.employee.update({
        where: { id: e.id },
        data: { phoneEnc: null, addressEnc: null, nextOfKinEnc: null, nextOfKinPhoneEnc: null, bankNameEnc: null, bankAccountEnc: null },
      });
      await this.audit.record(
        { actorId: p.userId, action: "hr.self.erase", entity: "employee", entityId: e.id, schoolId: p.schoolId },
        tx,
      );
      return { erased: true };
    });
  }

  private selfProfile(
    e: {
      jobTitle: string; department: string | null;
      phoneEnc: string | null; addressEnc: string | null;
      nextOfKinEnc: string | null; nextOfKinPhoneEnc: string | null;
      bankNameEnc: string | null; bankAccountEnc: string | null;
    },
    schoolId: string,
  ): SelfProfileDto {
    const dec = (v: string | null) => (v ? decryptField(v, schoolId) : null);
    return {
      jobTitle: e.jobTitle,
      department: e.department,
      phone: dec(e.phoneEnc),
      address: dec(e.addressEnc),
      nextOfKin: dec(e.nextOfKinEnc),
      nextOfKinPhone: dec(e.nextOfKinPhoneEnc),
      bankName: dec(e.bankNameEnc),
      bankAccount: dec(e.bankAccountEnc),
    };
  }

  /** Flat org nodes (ACTIVE employees) — the web builds the tree. hr.read. */
  async org(p: Principal): Promise<{ userId: string; name: string; jobTitle: string; department: string | null; gradeLevel: string | null; managerId: string | null }[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const employees = await tx.employee.findMany({
        where: { status: "ACTIVE" },
        select: { userId: true, jobTitle: true, department: true, gradeLevel: true, managerId: true },
      });
      const users = await tx.user.findMany({
        where: { id: { in: employees.map((e) => e.userId) } },
        select: { id: true, name: true },
      });
      const nameById = new Map(users.map((u) => [u.id, u.name]));
      return employees
        .map((e) => ({
          userId: e.userId,
          name: nameById.get(e.userId) ?? "Staff",
          jobTitle: e.jobTitle,
          department: e.department,
          gradeLevel: e.gradeLevel,
          managerId: e.managerId,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    });
  }

  /** Replace the encrypted salary/statutory ids with decrypted values for the
   *  (audited, hr.read-gated) reader. */
  /**
   * Employment row → what an HR reader is allowed to see.
   *
   * SECURITY: no ciphertext column leaves this mapper, as a RULE rather than a
   * list. It used to name the three it knew about — salary, TIN, RSA PIN — and
   * spread everything else. The six field-encrypted self-service columns
   * (phone/address/next of kin ×2/bank name/bank account) were added to the
   * model in a later batch, and rode straight out to every `hr.read` holder as
   * raw ciphertext: unusable to the client, unnecessary on the wire, and a blob
   * whose length still tells you something about the plaintext. Those fields
   * belong to `GET /hr/me`, which decrypts them for the one person they concern.
   *
   * The list was the bug, so the fix is not a longer list: any column added
   * later whose name ends in `Enc` is dropped without anyone remembering to come
   * back here. The staff member's own view and the payroll bank export read
   * those columns directly and decrypt what they need.
   */
  private decorate<T extends { salaryEnc: string | null; tinEnc?: string | null; rsaPinEnc?: string | null }>(
    e: T,
    schoolId: string,
  ) {
    const { salaryEnc, tinEnc, rsaPinEnc, ...rest } = e;
    const dec = salaryEnc ? decryptField(salaryEnc, schoolId) : null;
    return {
      ...withoutCiphertext(rest),
      salaryMinor: dec ? Number(dec) : null,
      tin: tinEnc ? decryptField(tinEnc, schoolId) : null,
      rsaPin: rsaPinEnc ? decryptField(rsaPinEnc, schoolId) : null,
    };
  }
}
