import { BULK_IMPORT_MAX_ROWS, bulkImportTooLarge } from "@sms/types";
import { isoDay } from "../common/calendar-day";
import { Body, Controller, Delete, Get, Header, Param, Post, Put, UseInterceptors } from "@nestjs/common";
import { IdempotencyInterceptor } from "../common/idempotency.interceptor";
import { z } from "zod";
import { ADMIN_PERMISSIONS, SIS_PERMISSIONS } from "@sms/types";
import type { SisImportColumnKey, StudentImportBatchDto } from "@sms/types";
import { RequirePermission } from "../auth/require-permission.decorator";
import { RequireStepUp } from "../auth/require-stepup.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { personName } from "../common/person-name";
import type { Principal } from "../integrity/integrity.foundation";
import { AdminService } from "./admin.service";
import { StudentImportService } from "./student-import.service";
import { SisNudgeService } from "../sis/sis-nudge.service";
import { JobRunsService } from "../maintenance/job-runs.service";

const roleSchema = z.object({ roleName: z.string().min(1).max(40) });
const createUserSchema = z.object({
  name: personName(200),
  // OPTIONAL: omit it and the service generates a school-scoped login identifier
  // (first.last@<slug>.com). Supplying one stays supported for
  // staff who already have a real address they want to sign in with.
  email: z.string().email().optional(),
  // The real, deliverable address — where receipts and reset links are sent.
  contactEmail: z.string().email().optional(),
  role: z.string().min(1).max(40),
  // No `password`: the server always generates the one-time credential. A
  // member of staff choosing a colleague's password is a credential they keep
  // knowing (the F32 sibling; no screen ever sent one).
});
/**
 * One validator per template column — TYPED AGAINST THE COLUMN LIST, so a column
 * cannot be added to the template without one.
 *
 * This schema was a THIRD hand-kept copy of the column list (the service and the
 * web component held the other two), and a Zod object STRIPS what it does not
 * declare. So `city`, `state` and `addressLine2` were offered by the template,
 * typed by a school, sent by the browser, and silently discarded at the door —
 * the school's work thrown away between the file and the database with every
 * status along the way a success.
 *
 * Found by driving a real import end to end against the live stack. Every unit
 * test passed: they call the service directly and never cross the boundary that
 * was dropping the columns. `Record<SisImportColumnKey, ZodTypeAny>` is the
 * durable fix — the next column fails to COMPILE without a validator rather than
 * being quietly dropped.
 */
const sisRowShape = {
  name: personName(200),
  // Optional: omitted => a sign-in identifier is generated from the name and the
  // school's domain. Most pupils have no address of their own.
  email: z.string().email().nullish(),
  admissionNumber: z.string().max(60).nullish(),
  dateOfBirth: isoDay.nullish(),
  gender: z.string().max(20).nullish(),
  phone: z.string().max(40).nullish(),
  addressLine1: z.string().max(400).nullish(),
  addressLine2: z.string().max(400).nullish(),
  city: z.string().max(120).nullish(),
  state: z.string().max(120).nullish(),
  class: z.string().max(120).nullish(),
  // The two LEGACY spellings, still accepted so a file a school built last term
  // keeps importing. Not template columns any more, so the check below does not
  // require them.
  address: z.string().max(400).nullish(),
  classId: z.string().uuid().nullish(),
};
/**
 * COMPLETENESS, at COMPILE TIME: every template column has a validator above.
 *
 * Without it the next column added to `SIS_IMPORT_COLUMNS` is offered to
 * schools, typed in, sent — and stripped here, silently. Expressed as an
 * assignment rather than a test because the failure has to land on whoever adds
 * the column, in the file they are already editing.
 */
type ColumnWithNoValidator = Exclude<SisImportColumnKey, keyof typeof sisRowShape>;
const _everyColumnValidated: [ColumnWithNoValidator] extends [never]
  ? true
  : ["a template column has no validator:", ColumnWithNoValidator] = true;
void _everyColumnValidated;
const sisRowSchema = z.object(sisRowShape);
// See BULK_IMPORT_MAX_ROWS: one upload must finish inside a request, because the
// sign-in slips ride only on the approval response. The outer .max is the DoS
// bound; the refine is what the uploader READS — "at most 200 element(s)" tells
// a school administrator nothing they can act on.
const sisImportSchema = z
  .object({ rows: z.array(sisRowSchema).min(1).max(2000) })
  .superRefine((v, ctx) => {
    if (v.rows.length > BULK_IMPORT_MAX_ROWS)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["rows"], message: bulkImportTooLarge("student", v.rows.length) });
  });
const rejectSchema = z.object({ note: z.string().max(1000).optional() });

@Controller("admin")
export class AdminController {
  constructor(
    private readonly jobRuns: JobRunsService,
    private readonly admin: AdminService,
    private readonly studentImport: StudentImportService,
    private readonly sisNudge: SisNudgeService,
  ) {}

  /**
   * School-wide roster exports. LEADERSHIP ONLY — gated on rbac.manage, which only
   * principal and school_admin hold, so a junior_admin or HR clerk cannot pull the
   * whole school. Columns are deliberately minimal (no contact/medical data) and
   * both reads are audited.
   */
  /**
   * Nudge this school's pupils whose SIS profile is still outstanding, on demand.
   * SCHOOL-SCOPED: the sweep is restricted to the caller's own schoolId from the
   * verified JWT, so this never becomes a cross-tenant trigger. The scheduled daily
   * job covers every school separately.
   */
  @Post("sis/nudge/run")
  @RequirePermission(ADMIN_PERMISSIONS.RBAC_MANAGE)
  runSisNudge(@CurrentPrincipal() p: Principal): Promise<{ nudged: number; scanned: number }> {
    return this.jobRuns.record("sis.nudge", "MANUAL", () =>
      this.sisNudge.sweep(p.schoolId).then((r) => ({ nudged: r.nudged, scanned: r.scanned })),
    );
  }

  @Get("export/staff.csv")
  @RequirePermission(ADMIN_PERMISSIONS.RBAC_MANAGE)
  @Header("Content-Type", "text/csv")
  @Header("Content-Disposition", 'attachment; filename="staff-roster.csv"')
  staffCsv(@CurrentPrincipal() p: Principal): Promise<string> {
    return this.admin.staffRosterCsv(p);
  }

  @Get("export/students.csv")
  @RequirePermission(ADMIN_PERMISSIONS.RBAC_MANAGE)
  @Header("Content-Type", "text/csv")
  @Header("Content-Disposition", 'attachment; filename="student-roster.csv"')
  studentsCsv(@CurrentPrincipal() p: Principal): Promise<string> {
    return this.admin.studentRosterCsv(p);
  }

  @Get("roles")
  @RequirePermission(ADMIN_PERMISSIONS.RBAC_MANAGE)
  roles(@CurrentPrincipal() p: Principal) {
    return this.admin.listRoles(p);
  }

  /** List this school's users (directory / staff picker). */
  @Get("users")
  @RequirePermission(ADMIN_PERMISSIONS.RBAC_MANAGE)
  users(@CurrentPrincipal() p: Principal) {
    return this.admin.listUsers(p);
  }

  /** Create a profile (any non-super_admin role) within the caller's own school. */
  @Post("users")
  @RequirePermission(ADMIN_PERMISSIONS.RBAC_MANAGE)
  createUser(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(createUserSchema)) body: z.infer<typeof createUserSchema>,
  ) {
    return this.admin.createUser(p, body);
  }

  @Post("users/:userId/roles")
  @RequirePermission(ADMIN_PERMISSIONS.RBAC_MANAGE)
  @RequireStepUp()
  assign(
    @CurrentPrincipal() p: Principal,
    @Param("userId") userId: string,
    @Body(new ZodValidationPipe(roleSchema)) body: { roleName: string },
  ) {
    return this.admin.assignRole(p, userId, body.roleName);
  }

  @Delete("users/:userId/roles/:roleName")
  @RequirePermission(ADMIN_PERMISSIONS.RBAC_MANAGE)
  @RequireStepUp()
  remove(@CurrentPrincipal() p: Principal, @Param("userId") userId: string, @Param("roleName") roleName: string) {
    return this.admin.removeRole(p, userId, roleName);
  }

  // --- school security policy: require MFA for all staff ---
  @Get("security/mfa-policy")
  @RequirePermission(ADMIN_PERMISSIONS.RBAC_MANAGE)
  mfaPolicy(@CurrentPrincipal() p: Principal) {
    return this.admin.getMfaPolicy(p);
  }

  /** Toggle the "all staff must enrol MFA" policy. Step-up gated (security). */
  @Put("security/mfa-policy")
  @RequirePermission(ADMIN_PERMISSIONS.RBAC_MANAGE)
  @RequireStepUp()
  setMfaPolicy(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(z.object({ requireStaffMfa: z.boolean() }))) body: { requireStaffMfa: boolean },
  ) {
    return this.admin.setMfaPolicy(p, body.requireStaffMfa);
  }

  // SECURITY (finding F4, Claude Security scan 2026-10-14): `POST
  // /admin/import/students` — a "legacy thin import" no screen linked to —
  // created every pupil with the platform's PUBLISHED demo password, no forced
  // reset and no expiry, behind one class.write holder and no second signature.
  // REMOVED rather than repaired: the maker-checker SIS import below does the
  // job, and a second unreviewed way to mint pupil accounts is a door to guard
  // for ever. Existing accounts still on that password are refused at login
  // outside a demo deployment (auth.service / published-secrets).

  // --- bulk SIS import with maker-checker -----------------------------------
  /** Download the CSV SIS template (header + example row). */
  @Get("students/import/template")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_IMPORT)
  @Header("Content-Type", "text/csv")
  @Header("Content-Disposition", 'attachment; filename="sis-import-template.csv"')
  importTemplate(): string {
    return this.studentImport.csvTemplate();
  }

  /** Stage a PENDING SIS batch (creates nothing yet; returns a dry-run summary). */
  @Post("students/import")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_IMPORT)
  // Pupils registered offline go as one batch from the device's outbox; a
  // resend after a dropped reply stages it ONCE.
  @UseInterceptors(IdempotencyInterceptor)
  stageImport(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(sisImportSchema)) body: z.infer<typeof sisImportSchema>,
  ): Promise<StudentImportBatchDto> {
    return this.studentImport.stage(p, body.rows);
  }

  @Get("students/import")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_IMPORT)
  listImports(@CurrentPrincipal() p: Principal): Promise<StudentImportBatchDto[]> {
    return this.studentImport.list(p);
  }

  @Get("students/import/:id")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_IMPORT)
  getImport(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<StudentImportBatchDto> {
    return this.studentImport.get(p, id);
  }

  /** Approve a PENDING batch — a DIFFERENT person than the uploader (SoD). */
  @Post("students/import/:id/approve")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_IMPORT)
  approveImport(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<StudentImportBatchDto> {
    return this.studentImport.approve(p, id);
  }

  @Post("students/import/:id/reject")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_IMPORT)
  rejectImport(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(rejectSchema)) body: z.infer<typeof rejectSchema>,
  ): Promise<StudentImportBatchDto> {
    return this.studentImport.reject(p, id, body.note);
  }
}
