import { Body, Controller, Get, Header, Param, Post, Query } from "@nestjs/common";
import { BULK_IMPORT_MAX_ROWS, bulkImportTooLarge, MODULES, SIS_PERMISSIONS } from "@sms/types";
import type { GuardianDirectoryPageDto, ParentImportBatchDto } from "@sms/types";
import { z } from "zod";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { personName } from "../common/person-name";
import type { Principal } from "../integrity/integrity.foundation";
import { ParentImportService } from "./parent-import.service";
import { GuardianDirectoryService } from "./guardian-directory.service";

const createSchema = z.object({
  name: personName(200),
  email: z.string().email().max(200),
  phone: z.string().max(40).nullish(),
  studentIds: z.array(z.string().uuid()).max(50).optional(),
  relationship: z.string().max(60).nullish(),
});

const rowSchema = z.object({
  name: personName(200),
  contactEmail: z.string().email().max(200),
  phone: z.string().max(40).nullish(),
  studentAdmissionNumbers: z.string().max(500).nullish(),
  studentEmails: z.string().max(1000).nullish(),
  relationship: z.string().max(60).nullish(),
});
// Same bound, same reason, same sentence as the student import.
const stageSchema = z
  .object({ rows: z.array(rowSchema).min(1).max(2000) })
  .superRefine((v, ctx) => {
    if (v.rows.length > BULK_IMPORT_MAX_ROWS)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["rows"], message: bulkImportTooLarge("parent", v.rows.length) });
  });
const rejectSchema = z.object({ note: z.string().max(1000).optional() });

const directoryQuerySchema = z.object({
  q: z.string().max(100).optional(),
  page: z.coerce.number().int().min(1).max(100_000).optional(),
  view: z.enum(["CURRENT", "ALL", "UNLINKED"]).optional(),
});

// Parent onboarding — ONE maker-checker process for a single parent and a CSV.
// `parent.import` STAGES (creates nothing, mints nothing); `parent.import.approve`
// (principal / school_admin, non-elevatable) APPROVES, and must be a DIFFERENT
// person — enforced in the service. Approval creates the accounts + links and
// returns the one-time passwords to the approver only. There is no step-up here
// (an earlier comment said there was; there never was): the second signature is
// the control, as it is for the student import.
@RequireModule(MODULES.SIS)
@Controller("admin/parents")
export class ParentImportController {
  constructor(
    private readonly parents: ParentImportService,
    private readonly directoryService: GuardianDirectoryService,
  ) {}

  /** STAGE one parent (or the reuse of an existing parent) for approval. */
  @Post()
  @RequirePermission(SIS_PERMISSIONS.PARENT_IMPORT)
  createSingle(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(createSchema))
    body: { name: string; email: string; phone?: string | null; studentIds?: string[]; relationship?: string | null },
  ): Promise<ParentImportBatchDto> {
    return this.parents.createSingle(p, body);
  }

  /** Blank CSV template (header + one example row). */
  @Get("import/template")
  @RequirePermission(SIS_PERMISSIONS.PARENT_IMPORT)
  @Header("Content-Type", "text/csv")
  @Header("Content-Disposition", 'attachment; filename="parent-import-template.csv"')
  template(): string {
    return this.parents.csvTemplate();
  }

  /** Stage a PENDING batch (creates nothing yet). */
  @Post("import")
  @RequirePermission(SIS_PERMISSIONS.PARENT_IMPORT)
  stage(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(stageSchema)) body: { rows: z.infer<typeof rowSchema>[] },
  ): Promise<ParentImportBatchDto> {
    return this.parents.stage(p, body.rows);
  }

  /**
   * Every parent in the school and the children linked to each — paged and
   * searched in SQL (a child's name or admission number finds their guardian),
   * audited. The same two permissions as the onboarding page it sits beside:
   * the people who create these links are the people who need to see them.
   */
  @Get("directory")
  @RequirePermission(SIS_PERMISSIONS.PARENT_IMPORT, SIS_PERMISSIONS.PARENT_IMPORT_APPROVE)
  directory(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodValidationPipe(directoryQuerySchema)) query: z.infer<typeof directoryQuerySchema>,
  ): Promise<GuardianDirectoryPageDto> {
    return this.directoryService.list(p, { q: query.q, page: query.page, view: query.view });
  }

  @Get("import")
  @RequirePermission(SIS_PERMISSIONS.PARENT_IMPORT, SIS_PERMISSIONS.PARENT_IMPORT_APPROVE)
  list(@CurrentPrincipal() p: Principal): Promise<ParentImportBatchDto[]> {
    return this.parents.list(p);
  }

  @Get("import/:id")
  @RequirePermission(SIS_PERMISSIONS.PARENT_IMPORT, SIS_PERMISSIONS.PARENT_IMPORT_APPROVE)
  getBatch(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<ParentImportBatchDto> {
    return this.parents.get(p, id);
  }

  /** Approve (SoD: different person) — creates accounts + links; credentials once, to the approver. */
  @Post("import/:id/approve")
  @RequirePermission(SIS_PERMISSIONS.PARENT_IMPORT_APPROVE)
  approve(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<ParentImportBatchDto> {
    return this.parents.approve(p, id);
  }

  /** Reject (an approver) or withdraw (whoever staged it) — the service decides which. */
  @Post("import/:id/reject")
  @RequirePermission(SIS_PERMISSIONS.PARENT_IMPORT, SIS_PERMISSIONS.PARENT_IMPORT_APPROVE)
  reject(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(rejectSchema)) body: { note?: string },
  ): Promise<ParentImportBatchDto> {
    return this.parents.reject(p, id, body.note);
  }
}
