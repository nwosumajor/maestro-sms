import type { ModuleGuide } from "./guide-types";
import type { ReferenceRoute } from "./reference-data";
import { TEACHING_GUIDES } from "./guides-teaching";
import { RECORDS_GUIDES } from "./guides-records";
import { MONEY_GUIDES } from "./guides-money";
import { PEOPLE_GUIDES } from "./guides-people";
import { SCHOOL_GUIDES } from "./guides-school";

/** Every module guide, in reading order. */
export const MODULE_GUIDES: ModuleGuide[] = [...TEACHING_GUIDES, ...RECORDS_GUIDES, ...MONEY_GUIDES, ...PEOPLE_GUIDES, ...SCHOOL_GUIDES];

/** Does `path` fall under one of a guide's `paths`? A prefix matches exactly or
 *  at a segment boundary ("/classes" covers "/classes/:id", not "/classesX"); a
 *  prefix ending in "$" matches that path ONLY ("/students$" is the pupil list,
 *  not every route about a pupil). */
export function underPath(path: string, prefix: string): boolean {
  if (prefix.endsWith("$")) return path === prefix.slice(0, -1);
  return path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
}

/** The guide whose table lists a route: the one with the MOST SPECIFIC matching
 *  prefix, so "/classes/:classId/attendance" belongs to Attendance rather than to
 *  the LMS guide that claims "/classes". An exact ("$") match beats any prefix.
 *  Null when no guide claims it — the completeness gate fails on that. */
export function ownerOf(path: string): ModuleGuide | null {
  let best: ModuleGuide | null = null;
  let bestLen = -1;
  for (const g of MODULE_GUIDES)
    for (const p of g.paths) {
      if (!underPath(path, p)) continue;
      const len = p.endsWith("$") ? Number.MAX_SAFE_INTEGER : p.length;
      if (len > bestLen) {
        best = g;
        bestLen = len;
      }
    }
  return best;
}

/** The routes a guide's table lists, in the generated order. */
export function routesOf(guide: ModuleGuide, routes: readonly ReferenceRoute[]): ReferenceRoute[] {
  return routes.filter((r) => ownerOf(r.path) === guide);
}
