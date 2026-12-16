// A mark entered offline waits on the device for hours. If somebody changed the
// same component meanwhile (a CBT push, the LMS, a colleague), the offline copy
// must not silently win: last-writer-wins on a grade is a wrong report card.
import { staleComponents } from "../../src/gradebook/term-result.service";

const base = { termId: "t", classId: "c", subjectId: "s", studentId: "p" };

describe("a mark entered offline must not overwrite a newer one", () => {
  it("online (no `expected`): never refused on this ground", () => {
    expect(staleComponents({ ...base, exam: 40 }, { exam: 55 })).toEqual([]);
  });

  it("refuses a component that moved since the device saw it, naming both values", () => {
    const out = staleComponents({ ...base, exam: 40, expected: { exam: null } }, { exam: 55 });
    expect(out).toEqual(["exam is now 55 (you saw blank)"]);
  });

  it("compares ONLY what the device changed — a CBT exam push does not block an offline class note", () => {
    expect(staleComponents({ ...base, classNote: 8, expected: { classNote: 6 } }, { exam: 55, classNote: 6 })).toEqual([]);
  });

  it("an unchanged stored value passes, blanks included", () => {
    expect(staleComponents({ ...base, midterm: 15, expected: { midterm: 12 } }, { midterm: 12 })).toEqual([]);
    expect(staleComponents({ ...base, midterm: 15, expected: { midterm: null } }, { midterm: null })).toEqual([]);
    expect(staleComponents({ ...base, midterm: 15, expected: { midterm: null } }, null)).toEqual([]);
  });

  it("a cleared mark counts as a change too", () => {
    expect(staleComponents({ ...base, assignment: 9, expected: { assignment: 7 } }, { assignment: null })).toEqual([
      "assignment is now blank (you saw 7)",
    ]);
  });
});
