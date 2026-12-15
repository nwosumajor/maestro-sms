// PUBLIC: check a statement of account. Unauthenticated by design, NOT
// module-gated (a statement already in somebody's hands must not stop verifying
// because the school's plan changed), and rate-limited — the 60-bit code is the
// control, the limit bounds noise. See statement-verify.service.ts.
import { Controller, Get, Param, UseGuards } from "@nestjs/common";
import type { StatementVerificationDto } from "@sms/types";
import { Public } from "../auth/public.decorator";
import { RateLimitGuard } from "../common/rate-limit.guard";
import { StatementVerifyService } from "./statement-verify.service";

@Controller("public/statement")
export class PublicStatementController {
  constructor(private readonly statements: StatementVerifyService) {}

  @Public()
  @Get("verify/:slug/:code")
  @UseGuards(new RateLimitGuard(30, 60_000))
  verify(@Param("slug") slug: string, @Param("code") code: string): Promise<StatementVerificationDto> {
    return this.statements.verify(slug, code);
  }
}
