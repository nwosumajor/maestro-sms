// =============================================================================
// Setting up two-factor gives the phone something to SCAN
// =============================================================================
// The enrol screen showed the raw base32 secret and the `otpauth://` URI as
// text, so on a phone — the only place an authenticator app lives — the user
// had to type 32 characters into Google Authenticator by hand. The enrol
// response now carries a QR of that URI, drawn by the API itself (a QR web
// service would be handed the secret), and names the product in the app.
// =============================================================================
import QRCode from "qrcode";
import { SecurityService } from "../../src/security/security.service";

const U = "11111111-1111-1111-1111-111111111111";
const S = "22222222-2222-2222-2222-222222222222";

function service(update = jest.fn()) {
  return Object.assign(Object.create(SecurityService.prototype) as object, {
    db: {
      runAsTenant: async (_c: unknown, fn: (tx: unknown) => unknown) =>
        fn({ user: { findUnique: async () => ({ email: "owner@sms.platform", mfaEnabled: false }), update } }),
    },
    audit: { record: jest.fn() },
  }) as unknown as SecurityService;
}

describe("enrolling in two-factor", () => {
  it("returns a PNG QR that encodes exactly the otpauth URI it returns", async () => {
    const out = await service().enrollMfa({ schoolId: S, userId: U, roles: ["super_admin"], permissions: [] });
    expect(out.qrDataUrl.startsWith("data:image/png;base64,")).toBe(true);
    // Same input, same options, same image: the picture is of THIS secret.
    const expected = await QRCode.toDataURL(out.otpauthUri, { errorCorrectionLevel: "M", margin: 2, width: 220 });
    expect(out.qrDataUrl).toBe(expected);
    const other = await QRCode.toDataURL(out.otpauthUri.replace(out.secret, "A".repeat(out.secret.length)), {
      errorCorrectionLevel: "M", margin: 2, width: 220,
    });
    expect(out.qrDataUrl).not.toBe(other);
    // Three PNG encodes, the first paying the qrcode/pngjs load: CPU work, not a
    // hang. Under the full suite's parallel workers it took over jest's 5 s
    // default on a CI runner (2026-12-11, PR #277) and failed a PR that touched
    // nothing here. The bound is generous; a REAL hang still fails.
  }, 30_000);

  it("the URI carries the secret and names MAESTRO-SMS as the issuer", async () => {
    const out = await service().enrollMfa({ schoolId: S, userId: U, roles: ["super_admin"], permissions: [] });
    const uri = new URL(out.otpauthUri);
    expect(uri.protocol).toBe("otpauth:");
    expect(uri.searchParams.get("secret")).toBe(out.secret);
    expect(uri.searchParams.get("issuer")).toBe("MAESTRO-SMS");
    expect(decodeURIComponent(uri.pathname)).toContain("MAESTRO-SMS:owner@sms.platform");
  });
});
