import * as fs from "fs";
import * as path from "path";
import { personNameProblem, stripPersonNameInput } from "@sms/types";
import { optionalPersonName, personName } from "./person-name";

describe("a person's name", () => {
  it.each([
    "Adéwálé Ọlátúnjí",
    "Ṣọlá Ade-Bello",
    "Adéwálé", // letters typed with COMBINING tone marks
    "Seán O'Brien",
    "Chuka O’Neil", // the curly apostrophe a phone keyboard types
    "John St. Clair Jr.",
    "Nnamdi",
    "Zoë Ångström",
    "محمد علي",
  ])("accepts %s", (name) => {
    expect(personNameProblem(name)).toBeNull();
    expect(personName(200).safeParse(name).success).toBe(true);
  });

  it.each(["Ada 2", "John123", "Mary@school", "Bola_Ade", "#Tunde", "1234", "Ngozi!", "...", "- '"])(
    "refuses %s",
    (name) => {
      expect(personNameProblem(name)).not.toBeNull();
      expect(personName(200).safeParse(name).success).toBe(false);
    },
  );

  it("is stored trimmed with one space between words", () => {
    expect(personName(200).parse("  Ada    Obi  ")).toBe("Ada Obi");
  });

  it("a REQUIRED name cannot be blank, an optional one can", () => {
    expect(personName(200).safeParse("   ").success).toBe(false);
    expect(optionalPersonName(200).safeParse("").success).toBe(true);
    expect(optionalPersonName(200).safeParse("Ada 2").success).toBe(false);
  });

  it("a form strips what the rule refuses and says how much", () => {
    expect(stripPersonNameInput("Ad4a O'Br1en-Ọlá ")).toEqual({ value: "Ada O'Bren-Ọlá ", removed: 2 });
  });

  // A guard on one door is not a guard: every field the API accepts that holds a
  // PERSON's name must go through the shared rule. Computed from source.
  it("every person-name field at the API boundary uses the shared rule", () => {
    const root = path.join(__dirname, "..");
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith(".controller.ts")) files.push(p);
      }
    };
    walk(root);
    expect(files.length).toBeGreaterThan(50);
    const PERSON_FIELDS = /\b(parentName|childName|applicantName|ownerName|contactName|principalName|guardianName|studentName|firstName|lastName|middleName|surname|fullName)\s*:\s*z\./;
    const offenders = files.flatMap((f) =>
      fs.readFileSync(f, "utf8").split("\n")
        .map((line, i) => ({ line, i }))
        .filter(({ line }) => PERSON_FIELDS.test(line))
        .map(({ i }) => `${path.relative(root, f)}:${i + 1}`),
    );
    expect(offenders).toEqual([]);
  });
});
