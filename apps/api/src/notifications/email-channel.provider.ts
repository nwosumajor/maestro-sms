import { Injectable } from "@nestjs/common";
import type {
  ChannelDeliveryRequest,
  NotificationChannelProvider,
} from "./notification.constants";
import { EmailService } from "./email.service";
import type { EmailBrandService } from "./email-brand.service";
import { publicWebUrl } from "../common/public-url";

/**
 * EMAIL-channel provider that CHAINS over another provider: EMAIL deliveries go
 * through the real EmailService transport (Resend/Postmark; log-stub when no
 * EMAIL_API_KEY); every other channel (SMS/PUSH) is delegated to the inner
 * provider (Twilio-SMS or the logging stub). This keeps ONE binding for the
 * notification pipeline while each channel gets its real gateway.
 */
@Injectable()
export class EmailChannelProvider implements NotificationChannelProvider {
  constructor(
    private readonly email: EmailService,
    private readonly inner: NotificationChannelProvider,
    /** Optional so a provider built without it still sends (platform brand). */
    private readonly brands?: EmailBrandService,
  ) {}

  async deliver(req: ChannelDeliveryRequest): Promise<{ ok: boolean; error?: string }> {
    if (req.channel !== "EMAIL") return this.inner.deliver(req);
    // A school's message goes out under the SCHOOL's name, colour and logo,
    // with a way back into the portal and a way to change what they receive.
    const brand = this.brands ? await this.brands.forSchool(req.schoolId) : undefined;
    const web = publicWebUrl();
    return this.email.send(req.target, req.title, req.body, {
      brand,
      action: { label: "View in the portal", url: `${web}/notifications` },
      footerNote: `You are receiving this because you are a member of ${brand?.name ?? "your school"}. Choose which emails you get: ${web}/account`,
    });
  }
}
