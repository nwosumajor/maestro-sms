import { Inject, Injectable, Logger } from "@nestjs/common";
import { prisma } from "@sms/db";
import { isSubscriptionInGoodStanding, PLATFORM_BRAND, type SubscriptionStatus } from "@sms/types";
import { TENANT_DATABASE, type TenantDatabase } from "../integrity/integrity.foundation";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import { publicWebUrl } from "../common/public-url";
import { brandColourOf, platformEmailBrand, type EmailBrand } from "./email-template";

const TTL_MS = 5 * 60_000;

/**
 * Which brand an email goes out under. A school's notification carries the
 * SCHOOL's name, colour and logo; anything else — or any failure to find out —
 * carries the platform's. Never throws: a brand is decoration, and an email
 * must not fail to send because its header could not be coloured.
 *
 * The logo is NOT a signed storage URL. A signed URL expires in minutes and an
 * email is opened days later, so the template points at the web app's stable
 * `/api/public/schools/<slug>/logo`, which redirects to a fresh signed URL at
 * the moment the image is fetched — and applies the SAME rule as the login
 * page: no logo once the subscription has lapsed past grace.
 */
@Injectable()
export class EmailBrandService {
  private readonly logger = new Logger("EmailBrand");
  private readonly cache = new Map<string, { at: number; brand: EmailBrand }>();

  constructor(@Inject(TENANT_DATABASE) private readonly db: TenantDatabase) {}

  platform(): EmailBrand {
    return platformEmailBrand();
  }

  async forSchool(schoolId: string | null | undefined): Promise<EmailBrand> {
    if (!schoolId) return this.platform();
    const hit = this.cache.get(schoolId);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.brand;
    try {
      // The registry is global (RLS-exempt); the platform org is not a school.
      const school = await prisma.school.findFirst({
        where: { id: schoolId },
        select: { name: true, slug: true, isPlatform: true },
      });
      if (!school || school.isPlatform) return this.platform();
      const { branding, goodStanding } = await this.db.runAsTenant({ schoolId, userId: SYSTEM_ACTOR_ID }, async (tx) => {
        const b = await tx.schoolBranding.findFirst({
          where: { schoolId },
          select: { logoKey: true, brandHue: true, brandSat: true, brandLight: true },
        });
        const sub = await tx.schoolSubscription.findFirst({ where: { schoolId }, select: { status: true, currentPeriodEnd: true } });
        return {
          branding: b,
          goodStanding: sub ? isSubscriptionInGoodStanding(sub.status as SubscriptionStatus, sub.currentPeriodEnd) : true,
        };
      });
      const brand: EmailBrand = {
        name: school.name,
        logoUrl: branding?.logoKey && goodStanding ? `${publicWebUrl()}/api/public/schools/${encodeURIComponent(school.slug)}/logo` : null,
        colour: brandColourOf(branding?.brandHue, branding?.brandSat, branding?.brandLight, PLATFORM_BRAND),
        viaPlatform: true,
      };
      this.cache.set(schoolId, { at: Date.now(), brand });
      return brand;
    } catch (err) {
      this.logger.warn(`could not resolve email brand for school ${schoolId}: ${(err as Error).message}`);
      return this.platform();
    }
  }
}
