"use client";

import * as React from "react";

/**
 * The value of a <select> over a list that can CHANGE while the page is open.
 *
 * // GOTCHA, and why this exists: `useState(list[0]?.id ?? "")` takes the
 * // default ONCE, at mount. When the list changes under it — the first class
 * // created on the same page (router.refresh() re-renders, it does not
 * // remount), the chosen one deleted, a filter reloading the options — the
 * // state keeps an id that is no longer an option, or "" from when the list
 * // was empty. A controlled <select> whose value matches no option DISPLAYS its
 * // first option anyway, so the form looks filled in and sends something else:
 * // "Cannot POST /classes//enrollments". 39 screens had the pattern; gate
 * // `a-choice-taken-once-at-mount` keeps it out.
 *
 * The returned value is DERIVED on every render, not corrected in an effect:
 * the held choice if it is still one of `ids`, otherwise `preferred` (if it
 * is), otherwise the first id, otherwise "". So what the box shows and what
 * the form sends are the same thing on every render, with no flash and no
 * second render. Cost is one pass over `ids` — the same order as rendering the
 * <option>s themselves, so it cannot be what makes a page slow.
 *
 * NOT for a search picker (StudentPicker / UserPicker): there the chosen id is
 * legitimately absent from the seed list, and snapping it back to the first
 * seed would bill or file against the wrong person.
 */
export function useChoice(
  ids: readonly string[] | null | undefined,
  preferred?: string,
): [string, React.Dispatch<React.SetStateAction<string>>] {
  const [picked, setPicked] = React.useState<string>(() => preferred ?? ids?.[0] ?? "");
  return [validChoice(picked, ids, preferred), setPicked];
}

/** The pure rule `useChoice` applies — also for choices held inside an object. */
export function validChoice(value: string, ids: readonly string[] | null | undefined, preferred?: string): string {
  const list = ids ?? [];
  if (value && list.includes(value)) return value;
  if (preferred && list.includes(preferred)) return preferred;
  return list[0] ?? "";
}
