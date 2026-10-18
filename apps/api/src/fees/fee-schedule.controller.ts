// =============================================================================
// Fee schedules — routes (finance stage 2). Reads: `fee.read` + the finance
// read scope (service, 404 otherwise). Writes: `fee.schedule.write`. Approval
// is NOT here — it is the workflow inbox (`fee.approve`, a different person).
// =============================================================================

import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from "@nestjs/common";
import { z } from "zod";
import {
  FEES_PERMISSIONS,
  FEE_ELIGIBILITY_KINDS,
  FEE_SCHEDULE_STATUSES,
  MODULES,
  type DocumentNumberingDto,
  type FeeCategoryDto,
  type FeeGenerationRunDto,
  type FeeScheduleDetailDto,
  type FeeScheduleOptionsDto,
  type FeeSchedulePageDto,
  type FeeSchedulePreviewDto,
} from "@sms/types";
import { isoDay } from "../common/calendar-day";
import { narrowStatus, pageNumber } from "../common/status-filter";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import type { Principal } from "../integrity/integrity.foundation";
import { FeeScheduleService } from "./fee-schedule.service";

const minorPositive = z.number().int().min(1).max(10_000_000_000);
const currency = z.string().regex(/^[A-Za-z]{3}$/, "a 3-letter currency code");

const categorySchema = z.object({
  code: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_]{0,23}$/, "letters, digits and _ (start with a letter)"),
  name: z.string().trim().min(1).max(120),
});
const categoryUpdateSchema = z.object({ name: z.string().trim().min(1).max(120).optional(), active: z.boolean().optional() });

const scheduleSchema = z.object({
  name: z.string().trim().min(2).max(160),
  description: z.string().max(2000).nullish(),
  sessionId: z.string().uuid(),
  termId: z.string().uuid().nullish(),
  dueDate: isoDay,
  currency: currency.optional(),
});
const scheduleUpdateSchema = scheduleSchema.partial();

const itemSchema = z.object({
  categoryId: z.string().uuid(),
  name: z.string().trim().min(1).max(200),
  amountMinor: minorPositive,
  mandatory: z.boolean().optional(),
  refundable: z.boolean().optional(),
  allocationPriority: z.number().int().min(0).max(10_000).optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
});
const itemUpdateSchema = itemSchema.partial();

const ruleSchema = z.object({
  scheduleItemId: z.string().uuid().nullish(),
  kind: z.enum(FEE_ELIGIBILITY_KINDS),
  value: z.string().max(200).nullish(),
});

/** `issue: false` leaves the generated bills as DRAFTs — invisible to families
 *  until issued (in bulk from /fees). Explicit, never defaulted to "tell 1,200
 *  families now". */
const generateSchema = z.object({ issue: z.boolean() });
const prefixSchema = z.object({ prefix: z.string().trim().min(1).max(8) });

@RequireModule(MODULES.FEES)
@Controller("fees")
export class FeeScheduleController {
  constructor(private readonly schedules: FeeScheduleService) {}

  // --- categories ---
  @Get("categories")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  listCategories(@CurrentPrincipal() p: Principal): Promise<FeeCategoryDto[]> {
    return this.schedules.listCategories(p);
  }

  @Post("categories")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  createCategory(@CurrentPrincipal() p: Principal, @Body(new ZodValidationPipe(categorySchema)) body: z.infer<typeof categorySchema>): Promise<FeeCategoryDto> {
    return this.schedules.createCategory(p, body);
  }

  @Patch("categories/:id")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  updateCategory(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(categoryUpdateSchema)) body: z.infer<typeof categoryUpdateSchema>,
  ): Promise<FeeCategoryDto> {
    return this.schedules.updateCategory(p, id, body);
  }

  // --- numbering (D5) ---
  @Get("numbering")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  numbering(@CurrentPrincipal() p: Principal): Promise<DocumentNumberingDto> {
    return this.schedules.getNumbering(p);
  }

  @Put("numbering")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  setNumbering(@CurrentPrincipal() p: Principal, @Body(new ZodValidationPipe(prefixSchema)) body: z.infer<typeof prefixSchema>): Promise<DocumentNumberingDto> {
    return this.schedules.setNumberingPrefix(p, body.prefix);
  }

  // --- schedules ---
  @Get("schedules")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  list(
    @CurrentPrincipal() p: Principal,
    @Query("status") status?: string,
    @Query("sessionId") sessionId?: string,
    @Query("page") page?: string,
  ): Promise<FeeSchedulePageDto> {
    return this.schedules.listSchedules(p, {
      status: narrowStatus(status, FEE_SCHEDULE_STATUSES),
      sessionId: sessionId ? z.string().uuid().parse(sessionId) : undefined,
      page: pageNumber(page),
    });
  }

  /** Declared BEFORE `schedules/:id`, or Express would read "options" as an id. */
  @Get("schedules/options")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  options(@CurrentPrincipal() p: Principal): Promise<FeeScheduleOptionsDto> {
    return this.schedules.editorOptions(p);
  }

  @Post("schedules")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  create(@CurrentPrincipal() p: Principal, @Body(new ZodValidationPipe(scheduleSchema)) body: z.infer<typeof scheduleSchema>): Promise<FeeScheduleDetailDto> {
    return this.schedules.createSchedule(p, body);
  }

  @Get("schedules/:id")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  get(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<FeeScheduleDetailDto> {
    return this.schedules.getSchedule(p, id);
  }

  @Patch("schedules/:id")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  update(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(scheduleUpdateSchema)) body: z.infer<typeof scheduleUpdateSchema>,
  ): Promise<FeeScheduleDetailDto> {
    return this.schedules.updateSchedule(p, id, body);
  }

  @Post("schedules/:id/items")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  addItem(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(itemSchema)) body: z.infer<typeof itemSchema>,
  ): Promise<FeeScheduleDetailDto> {
    return this.schedules.addItem(p, id, body);
  }

  @Patch("schedules/:id/items/:itemId")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  updateItem(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Param("itemId") itemId: string,
    @Body(new ZodValidationPipe(itemUpdateSchema)) body: z.infer<typeof itemUpdateSchema>,
  ): Promise<FeeScheduleDetailDto> {
    return this.schedules.updateItem(p, id, itemId, body);
  }

  @Delete("schedules/:id/items/:itemId")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  removeItem(@CurrentPrincipal() p: Principal, @Param("id") id: string, @Param("itemId") itemId: string): Promise<FeeScheduleDetailDto> {
    return this.schedules.removeItem(p, id, itemId);
  }

  @Post("schedules/:id/rules")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  addRule(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ruleSchema)) body: z.infer<typeof ruleSchema>,
  ): Promise<FeeScheduleDetailDto> {
    return this.schedules.addRule(p, id, body);
  }

  @Delete("schedules/:id/rules/:ruleId")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  removeRule(@CurrentPrincipal() p: Principal, @Param("id") id: string, @Param("ruleId") ruleId: string): Promise<FeeScheduleDetailDto> {
    return this.schedules.removeRule(p, id, ruleId);
  }

  @Get("schedules/:id/preview")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  preview(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<FeeSchedulePreviewDto> {
    return this.schedules.preview(p, id);
  }

  @Post("schedules/:id/submit")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  submit(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<FeeScheduleDetailDto> {
    return this.schedules.submit(p, id);
  }

  @Post("schedules/:id/take-back")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  takeBack(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<FeeScheduleDetailDto> {
    return this.schedules.takeBack(p, id);
  }

  @Post("schedules/:id/reopen")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  reopen(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<FeeScheduleDetailDto> {
    return this.schedules.reopen(p, id);
  }

  @Post("schedules/:id/new-version")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  newVersion(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<FeeScheduleDetailDto> {
    return this.schedules.newVersion(p, id);
  }

  @Post("schedules/:id/publish")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  publish(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(generateSchema)) body: z.infer<typeof generateSchema>,
  ): Promise<FeeGenerationRunDto> {
    return this.schedules.publish(p, id, body);
  }

  @Post("schedules/:id/generate")
  @RequirePermission(FEES_PERMISSIONS.FEE_SCHEDULE_WRITE)
  generate(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(generateSchema)) body: z.infer<typeof generateSchema>,
  ): Promise<FeeGenerationRunDto> {
    return this.schedules.generate(p, id, body);
  }
}
