// =============================================================================
// The school's QUESTION BANKS, reachable from the LMS.
// =============================================================================
// One bank, written once, used three ways: an LMS quiz (homework, a class
// test) imports from it, a quiz question can be saved into it, and a CBT exam
// draws its paper from it. The banks are the CBT module's tables; this door
// exists because a school can teach with the LMS without having bought the CBT
// exam hall, and its teachers still deserve to write a question once.
//
// A SECOND DOOR TO THE SAME ROOM, so it opens on the SAME LOCK: every route
// calls CbtService's own method — the author / subject-teacher / school-wide
// scoping, the 404-not-403, the reviewer-sees-no-answer-key rule and the audit
// rows are all the CBT module's, not a copy of them — and asks the same
// permission the CBT routes ask (`cbt.manage`). Only the PLAN gate differs:
// this one opens on the LMS module.
// =============================================================================
import { Body, Controller, Get, Param, Post } from "@nestjs/common";
import type { z } from "zod";
import { CBT_PERMISSIONS, MODULES, type CbtBankDto, type CbtBankQuestionsDto } from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import type { Principal } from "../integrity/integrity.foundation";
import { CbtService } from "./cbt.service";
import { bankSchema, questionsSchema } from "./cbt.controller";

// THE CBT ROUTES' OWN SCHEMAS — one boundary for both doors, so the two
// cannot drift apart on what a question may hold.
@RequireModule(MODULES.LMS)
@Controller("question-banks")
export class QuestionBankController {
  constructor(private readonly cbt: CbtService) {}

  @Get()
  @RequirePermission(CBT_PERMISSIONS.CBT_MANAGE)
  list(@CurrentPrincipal() p: Principal): Promise<CbtBankDto[]> {
    return this.cbt.listBanks(p);
  }

  @Post()
  @RequirePermission(CBT_PERMISSIONS.CBT_MANAGE)
  create(@CurrentPrincipal() p: Principal, @Body(new ZodValidationPipe(bankSchema)) b: z.infer<typeof bankSchema>): Promise<CbtBankDto> {
    return this.cbt.createBank(p, b);
  }

  @Get(":id/questions")
  @RequirePermission(CBT_PERMISSIONS.CBT_MANAGE)
  questions(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<CbtBankQuestionsDto> {
    return this.cbt.getBankQuestions(p, id);
  }

  @Post(":id/questions")
  @RequirePermission(CBT_PERMISSIONS.CBT_MANAGE)
  addQuestions(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(questionsSchema)) b: z.infer<typeof questionsSchema>,
  ): Promise<{ added: number }> {
    return this.cbt.addQuestions(p, id, b.questions);
  }
}
