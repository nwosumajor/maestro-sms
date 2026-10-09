import Link from "next/link";
import { MODULE_CATALOG } from "@sms/types";
import { auth } from "@/lib/auth";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { REFERENCE_ROUTES, type ReferenceRoute } from "@/lib/reference/reference-data";
import { MODULE_GUIDES, routesOf } from "@/lib/reference/module-guides";
import { GUIDE_GROUPS, type ModuleGuide } from "@/lib/reference/guide-types";
import { OpenOnHash } from "@/components/reference/OpenOnHash";

export const dynamic = "force-dynamic";

// The Module & API reference: for each module, who does what, the process flows
// step by step, and every API route behind them with its permission and gates.
//
// The ROUTE TABLES are generated from the controllers (`build:api-doc`, checked
// by `api-doc-is-current`); the GUIDES are written, and
// `module-reference-is-complete` fails the build if a guide names a route that
// does not exist or a route belongs to no guide. So a flow here cannot point at
// an endpoint that was removed, and a new endpoint cannot go undocumented.
//
// For STAFF. A pupil or parent is sent to /help: nothing here is secret (the
// same inventory is API.md in the repository), but it is written for the people
// who configure and support the school, not for families.

const MODULE_LABEL = new Map<string, string>(MODULE_CATALOG.map((m) => [m.key, m.label]));

const anchor = (method: string, path: string) =>
  `r-${method}-${path}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+$/, "");

function MethodTag({ method }: { method: string }) {
  const tone =
    method === "GET"
      ? "bg-sky-500/10 text-sky-700 dark:text-sky-300"
      : method === "DELETE"
        ? "bg-red-500/10 text-red-700 dark:text-red-300"
        : "bg-amber-500/10 text-amber-800 dark:text-amber-300";
  return <span className={`inline-block min-w-[3.5rem] rounded px-1.5 py-0.5 text-center font-mono text-[11px] font-semibold ${tone}`}>{method}</span>;
}

function RouteChip({ route, owner }: { route: string; owner: ModuleGuide | undefined }) {
  const [method, ...rest] = route.split(" ");
  const path = rest.join(" ");
  // A route documented in another module's table links there.
  return (
    <a
      href={`#${anchor(method, path)}`}
      className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] hover:border-primary"
      title={owner ? `Listed under ${owner.title}` : undefined}
    >
      <span className="font-semibold">{method}</span> {path}
    </a>
  );
}

function RouteTable({ routes }: { routes: ReferenceRoute[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs">
        <thead className="text-muted-foreground">
          <tr className="border-b border-border">
            <th className="py-1.5 pr-2 font-medium">Method</th>
            <th className="py-1.5 pr-2 font-medium">Path</th>
            <th className="py-1.5 pr-2 font-medium">Who may call it</th>
            <th className="py-1.5 font-medium">What it does</th>
          </tr>
        </thead>
        <tbody>
          {routes.map((r) => (
            <tr key={`${r.method} ${r.path}`} id={anchor(r.method, r.path)} className="scroll-mt-24 border-b border-border/60 align-top target:bg-primary/10">
              <td className="py-1.5 pr-2">
                <MethodTag method={r.method} />
              </td>
              <td className="whitespace-nowrap py-1.5 pr-3 font-mono text-[11px]">{r.path}</td>
              <td className="py-1.5 pr-2">
                {r.isPublic ? (
                  <span className="font-medium">Public — no sign-in</span>
                ) : r.permissions.length === 0 ? (
                  <span className="text-muted-foreground">Any signed-in user</span>
                ) : (
                  <span className="font-mono text-[11px]">{r.permissions.join(" or ")}</span>
                )}
                {r.stepUp && <span className="mt-0.5 block text-amber-700 dark:text-amber-300">Password re-confirmed</span>}
                {r.module && <span className="mt-0.5 block text-muted-foreground">Module: {MODULE_LABEL.get(r.module) ?? r.module}</span>}
              </td>
              <td className="min-w-[16rem] py-1.5">{r.purpose.replace(/`/g, "")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default async function ReferencePage() {
  const session = await auth();
  const user = session!.user;
  const roles = user.roles ?? [];
  const isStaff = roles.some((r) => r !== "student" && r !== "parent");
  // Null modules = an older session; do not claim anything is off the plan.
  const onPlan = (m: string) => !user.modules || user.modules.includes(m);

  const owners = new Map<string, ModuleGuide>();
  const tables = new Map<string, ReferenceRoute[]>();
  for (const g of MODULE_GUIDES) {
    const rs = routesOf(g, REFERENCE_ROUTES);
    tables.set(g.key, rs);
    for (const r of rs) owners.set(`${r.method} ${r.path}`, g);
  }

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="help" permissions={user.permissions}>
      <div className="space-y-6">
        <PageHeader
          title={<>Module &amp; API reference</>}
          subtitle={
            <>
              Every module: who does what, each process step by step, and the {REFERENCE_ROUTES.length} API routes behind them — with the
              permission each needs. For the everyday how-to, see <Link href="/help" className="underline">Help</Link>.
            </>
          }
        />

        {!isStaff ? (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">This reference is for school staff</CardTitle>
              <CardDescription>
                It documents how the system is set up and run. Everything a pupil or a family does is explained in{" "}
                <Link href="/help" className="underline">Help</Link>.
              </CardDescription>
            </CardHeader>
          </Card>
        ) : (
          <>
            <OpenOnHash />
            <Card>
              <CardHeader>
                <CardTitle className="text-base">How to read this</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm text-muted-foreground">
                <p>
                  Each module opens with the roles involved and a summary, then its processes as numbered steps. Every step names the routes
                  it uses — select one to jump to its row. Each module ends with a table of all its routes.
                </p>
                <p>
                  <span className="font-medium text-foreground">Who may call it</span> lists the permissions; any one of them is enough.
                  Holding the permission is not always enough: most modules also limit which records you see (a teacher their classes, a
                  parent their children), and a module off your school&apos;s plan answers “not found”.{" "}
                  <span className="font-medium text-foreground">Password re-confirmed</span> means the action asks for your password
                  again first.
                </p>
                <p>The route tables are generated from the system itself, so a route listed here exists and one that is not listed does not.</p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">Contents</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
                {GUIDE_GROUPS.map((group) => (
                  <div key={group}>
                    <div className="mb-1 font-medium">{group}</div>
                    <ul className="space-y-0.5">
                      {MODULE_GUIDES.filter((g) => g.group === group).map((g) => (
                        <li key={g.key}>
                          <a href={`#${g.key}`} className="text-muted-foreground hover:text-foreground hover:underline">
                            {g.title}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </CardContent>
            </Card>

            {GUIDE_GROUPS.map((group) => (
              <section key={group} className="space-y-4">
                <h2 className="font-display text-xl">{group}</h2>
                {MODULE_GUIDES.filter((g) => g.group === group).map((g) => {
                  const off = g.modules.filter((m) => !onPlan(m));
                  const rows = tables.get(g.key) ?? [];
                  return (
                    <Card key={g.key} id={g.key} className="scroll-mt-20">
                      <CardHeader>
                        <CardTitle className="text-base">{g.title}</CardTitle>
                        <CardDescription>{g.summary}</CardDescription>
                        <div className="flex flex-wrap gap-1.5 pt-1 text-[11px]">
                          {g.modules.length === 0 ? (
                            <span className="rounded bg-muted px-1.5 py-0.5">Every plan</span>
                          ) : (
                            g.modules.map((m) => (
                              <span key={m} className={`rounded px-1.5 py-0.5 ${onPlan(m) ? "bg-muted" : "bg-amber-500/10 text-amber-800 dark:text-amber-300"}`}>
                                Module: {MODULE_LABEL.get(m) ?? m}
                                {!onPlan(m) && " — not on your school's plan"}
                              </span>
                            ))
                          )}
                        </div>
                        {off.length > 0 && <p className="text-xs text-muted-foreground">Its screens and routes answer “not found” until the module is added to your plan (Billing).</p>}
                      </CardHeader>
                      <CardContent className="space-y-5">
                        <div>
                          <h3 className="mb-1.5 text-sm font-medium">Who does what</h3>
                          <ul className="space-y-1 text-sm">
                            {g.roles.map((r) => (
                              <li key={r.role}>
                                <span className="font-medium">{r.role}</span> <span className="text-muted-foreground">— {r.does}</span>
                              </li>
                            ))}
                          </ul>
                        </div>

                        {g.flows.map((f) => (
                          <div key={f.title}>
                            <h3 className="mb-1.5 text-sm font-medium">{f.title}</h3>
                            <ol className="space-y-2.5">
                              {f.steps.map((s, i) => (
                                <li key={i} className="flex gap-3 text-sm">
                                  <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-primary/10 text-xs font-semibold text-primary">{i + 1}</span>
                                  <div className="min-w-0 space-y-1">
                                    <div>
                                      <span className="font-medium">{s.who}:</span> <span className="text-muted-foreground">{s.text}</span>
                                    </div>
                                    <div className="flex flex-wrap gap-1">
                                      {s.routes.map((r) => (
                                        <RouteChip key={r} route={r} owner={owners.get(r)} />
                                      ))}
                                    </div>
                                  </div>
                                </li>
                              ))}
                            </ol>
                          </div>
                        ))}

                        {g.rules && g.rules.length > 0 && (
                          <div>
                            <h3 className="mb-1.5 text-sm font-medium">Rules worth knowing</h3>
                            <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                              {g.rules.map((r) => (
                                <li key={r}>{r}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        <details className="rounded-md border border-border">
                          <summary className="cursor-pointer px-3 py-2 text-sm font-medium">All {rows.length} routes</summary>
                          <div className="px-3 pb-3">
                            <RouteTable routes={rows} />
                          </div>
                        </details>
                      </CardContent>
                    </Card>
                  );
                })}
              </section>
            ))}
          </>
        )}
      </div>
    </AppShell>
  );
}
