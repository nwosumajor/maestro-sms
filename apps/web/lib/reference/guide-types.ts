// The shape of a module guide on the Module & API reference (/reference).
//
// A guide is WRITTEN (what a module is for, who uses it, its process flows) and
// its route table is GENERATED (every route whose path falls under one of its
// `paths`). Each flow step names the exact routes behind it as "METHOD /path",
// and `module-reference-is-complete.test.ts` fails the build if a named route
// does not exist, if any route the API declares belongs to no guide, or if a
// plan module has no guide.

/** The reference's chapters, in reading order. */
export const GUIDE_GROUPS = [
  "Teaching & learning",
  "Pupils & records",
  "Money",
  "People & communication",
  "Running the school",
  "The platform",
] as const;
export type GuideGroup = (typeof GUIDE_GROUPS)[number];

export interface FlowStep {
  /** Who does this step — a role, or "System" for a scheduled job. */
  who: string;
  text: string;
  /** "METHOD /path" exactly as the API declares it. */
  routes: string[];
}

export interface Flow {
  title: string;
  steps: FlowStep[];
}

export interface ModuleGuide {
  key: string;
  title: string;
  group: GuideGroup;
  /** The plan modules this guide covers ([] for always-on areas). */
  modules: string[];
  /** Who uses it and what each does. */
  roles: Array<{ role: string; does: string }>;
  summary: string;
  /** Routes whose path starts with any of these belong to this guide. */
  paths: string[];
  flows: Flow[];
  /** Rules worth knowing: limits, retention, what is refused and why. */
  rules?: string[];
}
