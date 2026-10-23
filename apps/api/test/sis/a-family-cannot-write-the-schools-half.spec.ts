/**
 * The family's save refuses the school's half at the boundary. `.strict()`, so
 * an admission number or an office note in the body is a 400 — not silently
 * dropped, which would let a client believe it had saved one.
 */
import { familyProfileSchema } from "../../src/sis/sis.controller";

describe("the family's profile save", () => {
  it("takes the family's fields", () => {
    expect(familyProfileSchema.safeParse({ city: "Ikeja", dateOfBirth: "2013-05-04", email: "" }).success).toBe(true);
  });
  it("refuses the admission number and the office's notes", () => {
    for (const k of ["admissionNumber", "notes", "profileStatus", "approvedAt"]) {
      expect({ k, ok: familyProfileSchema.safeParse({ [k]: "x" }).success }).toEqual({ k, ok: false });
    }
  });
  it("refuses a day that does not exist", () => {
    expect(familyProfileSchema.safeParse({ dateOfBirth: "2013-02-30" }).success).toBe(false);
  });
});
