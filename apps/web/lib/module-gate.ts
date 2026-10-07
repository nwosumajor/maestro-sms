import { redirect } from "next/navigation";
import { MODULE_CATALOG, type ModuleKey } from "@sms/types";

/**
 * A MODULE THE PLAN DOES NOT INCLUDE IS NOT A PAGE TO RENDER.
 *
 * The nav hides a section whose module is off, and the API 404s its routes —
 * but the PAGES checked only the permission, so a URL typed or bookmarked
 * opened the section anyway: `/cbt` on a Standard school drew an empty exam
 * console ("No exams yet") whose every form failed on Save with a 404. A
 * control that appears to work and does not is worse than one that is absent.
 *
 * Called at the top of every module page, beside the permission gate; the set
 * is enforced by `every-module-page-checks-the-plan`, which reads the nav.
 * Fails OPEN when the session carries no module list (an older session), the
 * same rule the nav applies — the API still refuses.
 */
export function requireModule(user: { modules?: string[] | null }, module: ModuleKey): void {
  if (user.modules && !user.modules.includes(module)) {
    redirect(`/dashboard?notInPlan=${encodeURIComponent(module)}`);
  }
}

/** The label of a module for the dashboard's "not in your plan" notice, or null for a value that is not one. */
export function moduleLabel(key: string | undefined): string | null {
  if (!key) return null;
  return MODULE_CATALOG.find((m) => m.key === key)?.label ?? null;
}
