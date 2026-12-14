// ONE rule for "this field holds a PERSON's name" — shared by every form that
// asks for one (which strips what it refuses as the user types) and by every
// API boundary that accepts one (which refuses what got past the form).
//
// // GOTCHA: "alphabet only" is the WRONG rule and would refuse real people.
// Nigerian names carry tone marks (Adéwálé, Ọlátúnjí, Ṣọlá — often typed as a
// letter plus a COMBINING mark, which is not itself a letter), and names
// everywhere carry hyphens (Ade-Bello), apostrophes (O'Brien, and the curly ’
// a phone keyboard types) and full stops (Jr., St. John). So the rule is: any
// LETTER in any script, combining marks, spaces, - ' ’ and . — and nothing
// else. Digits and symbols are what it exists to keep out.
//
// Only PERSON names. A school, class ("JSS 1A"), route ("Route 3"), hostel
// room or document legitimately holds a digit and must not use this.

const DISALLOWED = /[^\p{L}\p{M}\s'’.\-]/gu;
const HAS_LETTER = /\p{L}/u;

export const PERSON_NAME_RULE =
  "A name can use letters, spaces, hyphens (-), apostrophes (') and full stops only — no numbers or symbols.";

/** Tidy a name for storage: trim, and one space between words. */
export function normalizePersonName(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

/** Why this name is refused, or null when it is acceptable. Blank is not judged
 *  here: whether a name is REQUIRED is the field's business. */
export function personNameProblem(raw: string): string | null {
  const v = normalizePersonName(raw);
  if (!v) return null;
  if (v.normalize("NFC").match(DISALLOWED)) return PERSON_NAME_RULE;
  if (!HAS_LETTER.test(v)) return "A name must contain at least one letter.";
  return null;
}

/** For an input as it is typed: drop the characters the rule refuses. Spacing
 *  is left alone (the user may be about to type the next word). Returns how
 *  many characters were removed so the field can say why. */
export function stripPersonNameInput(raw: string): { value: string; removed: number } {
  const value = raw.replace(DISALLOWED, "");
  return { value, removed: raw.length - value.length };
}
