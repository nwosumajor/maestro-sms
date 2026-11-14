// =============================================================================
// Field-level encryption — round-trip, per-tenant key isolation, passthrough
// =============================================================================

import { FieldDecryptionError, encryptField, decryptField, encryptionEnabled, keyFingerprint } from "../../src/foundation/field-crypto";

const KEY = Buffer.alloc(32, 11).toString("base64"); // NOT the example key:
// that value is published in this repository and is refused by keyProblem(),
// which would silently disable encryption and make this suite assert nothing. // 32 bytes base64

describe("field-crypto", () => {
  const schoolA = "11111111-1111-1111-1111-111111111111";
  const schoolB = "22222222-2222-2222-2222-222222222222";

  beforeAll(() => { process.env.DATA_ENCRYPTION_KEY = KEY; });

  it("round-trips a value for a tenant", () => {
    const blob = encryptField("peanut allergy", schoolA);
    expect(blob).toMatch(/^enc:v1:/);
    expect(blob).not.toContain("peanut");
    expect(decryptField(blob, schoolA)).toBe("peanut allergy");
  });

  it("a different tenant's key cannot read the ciphertext", () => {
    const blob = encryptField("epilepsy", schoolA);
    // Wrong key -> auth tag fails -> THROWS. It used to return "", which every
    // reader took as a value: Number("") is 0, so a salary read with the wrong
    // key was a salary of nothing, and a payroll run on it reported success.
    expect(() => decryptField(blob, schoolB)).toThrow(FieldDecryptionError);
  });

  it("passes through null and legacy plaintext", () => {
    expect(encryptField(null, schoolA)).toBeNull();
    expect(decryptField("just plaintext", schoolA)).toBe("just plaintext");
  });

  it("is disabled (plaintext) when no key is configured", () => {
    const saved = process.env.DATA_ENCRYPTION_KEY;
    delete process.env.DATA_ENCRYPTION_KEY;
    expect(encryptionEnabled()).toBe(false);
    expect(encryptField("x", schoolA)).toBe("x");
    process.env.DATA_ENCRYPTION_KEY = saved;
  });

  it("a value written under a different MASTER key throws too, and the error carries nothing", () => {
    const blob = encryptField("120000", schoolA);
    process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 12).toString("base64");
    let caught: unknown;
    try { decryptField(blob, schoolA); } catch (e) { caught = e; }
    process.env.DATA_ENCRYPTION_KEY = KEY;
    expect(caught).toBeInstanceOf(FieldDecryptionError);
    expect(String((caught as Error).message)).not.toContain("120000");
    expect(String((caught as Error).message)).not.toContain(blob as string);
  });

  it("the fingerprint identifies the key: stable, different per key, never the key, null with none", () => {
    const a = keyFingerprint();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(keyFingerprint()).toBe(a);
    expect(a).not.toContain(KEY);
    process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 12).toString("base64");
    expect(keyFingerprint()).not.toBe(a);
    delete process.env.DATA_ENCRYPTION_KEY;
    expect(keyFingerprint()).toBeNull();
    process.env.DATA_ENCRYPTION_KEY = KEY;
  });
});
