/**
 * A printed report card says whether the FAMILY got their copy.
 *
 * The server withholds the vault copy (the one guardians are notified about)
 * while any of the term's marks are unpublished, and says so in a header. Every
 * print button said only "Saved <file>", so a teacher printing early believed
 * the family had theirs. `filedNote` turns the header into the sentence.
 */
import { filedNote } from "@/lib/report-card-download";

const h = (o: Record<string, string>) => new Headers(o);

describe("says whether the family got a copy", () => {
  it("says the family was sent it when it was filed", () => {
    expect(filedNote(h({ "x-report-card-filed": "yes" }))).toMatch(/guardians were told/);
  });

  it("says it was NOT sent, and how many marks are holding it back", () => {
    const note = filedNote(h({ "x-report-card-filed": "no", "x-report-card-unpublished-marks": "3" }));
    expect(note).toMatch(/Not sent to the family/);
    expect(note).toMatch(/3 marks are not yet published/);
  });

  it("says nothing when the server said nothing (an older API)", () => {
    expect(filedNote(h({}))).toBe("");
  });
});
