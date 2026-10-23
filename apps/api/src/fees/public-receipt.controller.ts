// PUBLIC: check a receipt. Unauthenticated by design, NOT module-gated (a
// receipt already in somebody's hands must not stop verifying because the
// school's plan changed), and rate-limited — the 60-bit code is the control,
// the limit bounds noise. See receipt-verify.service.ts.
import { Controller, Get, Param, UseGuards } from "@nestjs/common";
import type { ReceiptVerificationDto } from "@sms/types";
import { Public } from "../auth/public.decorator";
import { RateLimitGuard } from "../common/rate-limit.guard";
import { ReceiptVerifyService } from "./receipt-verify.service";

@Controller("public/receipt")
export class PublicReceiptController {
  constructor(private readonly receipts: ReceiptVerifyService) {}

  @Public()
  @Get("verify/:slug/:code")
  @UseGuards(new RateLimitGuard(30, 60_000))
  verify(@Param("slug") slug: string, @Param("code") code: string): Promise<ReceiptVerificationDto> {
    return this.receipts.verify(slug, code);
  }
}
