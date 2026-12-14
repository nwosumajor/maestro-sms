import { readability, READABLE_CONTRAST, hexToHsl } from "@sms/types";
import { headerColour, platformEmailBrand, renderEmail, safeHttpUrl, type EmailBrand } from "./email-template";
import { EmailChannelProvider } from "./email-channel.provider";
import type { EmailService } from "./email.service";
import type { EmailBrandService } from "./email-brand.service";
import type { NotificationChannelProvider } from "./notification.constants";

const school: EmailBrand = {
  name: "St. Andrew's Academy",
  logoUrl: "https://app.example.com/api/public/schools/st-andrews/logo",
  colour: { h: 350, s: 65, l: 25 },
  viaPlatform: true,
};

describe("the branded email", () => {
  it("carries the school's name, logo and colour, and says who sent it", () => {
    const { html, text } = renderEmail({ subject: "Ada was absent today", body: "Ada was marked absent.", brand: school });
    expect(html).toContain("St. Andrew&#39;s Academy");
    expect(html).toContain('src="https://app.example.com/api/public/schools/st-andrews/logo"');
    expect(html).toContain(`background:${headerColour(school.colour)}`);
    expect(html).toContain("Sent by St. Andrew&#39;s Academy via MAESTRO-SMS");
    expect(text.split("\n")[0]).toBe("St. Andrew's Academy");
    expect(text).toContain("Ada was marked absent.");
  });

  it("prints the school name as TEXT even with no logo (clients block images)", () => {
    const { html } = renderEmail({ subject: "s", body: "b", brand: { ...school, logoUrl: null } });
    expect(html).not.toContain("<img");
    expect(html).toContain("St. Andrew&#39;s Academy</td>");
  });

  it("escapes what a school wrote — no markup of theirs reaches the HTML", () => {
    const { html } = renderEmail({
      subject: "<script>alert(1)</script>",
      body: 'Hi <img src=x onerror=alert(1)> "quoted"',
      brand: school,
    });
    expect(html).not.toMatch(/<script|<img src=x|onerror=alert\(1\)>/);
    expect(html).toContain("&lt;script&gt;");
  });

  it("turns http(s) links into links and nothing else", () => {
    const { html } = renderEmail({
      subject: "s",
      body: "Pay here: https://pay.example.com/i/123. Or javascript:alert(1)",
      brand: school,
    });
    expect(html).toContain('href="https://pay.example.com/i/123"');
    expect(html).not.toContain('href="javascript');
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("data:text/html,hi")).toBeNull();
  });

  it("keeps paragraphs and line breaks", () => {
    const { html } = renderEmail({ subject: "s", body: "Line one\nLine two\n\nNew paragraph", brand: school });
    expect(html).toContain("Line one<br>Line two</p>");
    expect((html.match(/<p style/g) ?? []).length).toBe(2);
  });

  it("a pale brand colour is darkened until white header text is readable", () => {
    const hex = headerColour({ h: 50, s: 90, l: 75 });
    expect(readability(hexToHsl(hex)!).light).toBeGreaterThanOrEqual(READABLE_CONTRAST - 0.1);
  });

  it("a button only for a real http(s) link, and its plain-text twin", () => {
    const ok = renderEmail({ subject: "s", body: "b", brand: school, action: { label: "View in the portal", url: "https://app.example.com/notifications" } });
    expect(ok.html).toContain(">View in the portal</a>");
    expect(ok.text).toContain("View in the portal: https://app.example.com/notifications");
    const bad = renderEmail({ subject: "s", body: "b", brand: school, action: { label: "Click", url: "javascript:alert(1)" } });
    expect(bad.html).not.toContain(">Click</a>");
  });

  it("the platform's own brand is used for direct sends", () => {
    const b = platformEmailBrand();
    expect(b.name).toBe("MAESTRO-SMS");
    expect(b.viaPlatform).toBe(false);
    expect(renderEmail({ subject: "s", body: "b", brand: b }).html).toContain("Sent by MAESTRO-SMS.");
  });
});

describe("a school's notification email goes out under the school's brand", () => {
  it("passes the school's brand, a portal button and a preferences line", async () => {
    const send = jest.fn(async () => ({ ok: true }));
    const forSchool = jest.fn(async () => school);
    const provider = new EmailChannelProvider(
      { send } as unknown as EmailService,
      { deliver: jest.fn() } as unknown as NotificationChannelProvider,
      { forSchool } as unknown as EmailBrandService,
    );
    await provider.deliver({ channel: "EMAIL", schoolId: "school-1", target: "p@x.y", title: "T", body: "B" });
    expect(forSchool).toHaveBeenCalledWith("school-1");
    const look = (send.mock.calls[0] as unknown as [string, string, string, { brand: EmailBrand; action: { url: string }; footerNote: string }])[3];
    expect(look.brand).toBe(school);
    expect(look.action.url).toMatch(/\/notifications$/);
    expect(look.footerNote).toMatch(/\/account$/);
  });
});
