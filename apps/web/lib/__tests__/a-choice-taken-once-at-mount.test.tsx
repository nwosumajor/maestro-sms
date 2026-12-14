// A <select>'s choice taken ONCE from a list that can change under the page.
// `useState(list[0]?.id ?? "")` keeps "" from when the list was empty, or an id
// since deleted, while the controlled <select> DISPLAYS its first option — the
// form looks filled in and sends something else. Found as
// "Cannot POST /classes//enrollments" on Manage classes; 39 screens had it.
// The rule is `useChoice` / `validChoice` (lib/use-choice.ts); a person found
// by SEARCH starts empty instead.
import { readFileSync, readdirSync, statSync } from "fs";
import path from "path";
import { act, renderHook } from "@testing-library/react";
import { useChoice, validChoice } from "../use-choice";

const WEB = path.join(__dirname, "../..");

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (e === "node_modules" || e === ".next" || e === "__tests__") continue;
    const p = path.join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(p)) out.push(p);
  }
  return out;
}

describe("a choice is never taken once from a list that can change", () => {
  const files = [...walk(path.join(WEB, "components")), ...walk(path.join(WEB, "app"))];

  it("scanned the web app", () => {
    expect(files.length).toBeGreaterThan(300);
  });

  it("no useState seeds itself from the first item of a (non-constant) list", () => {
    // `useState(x[0]…)` / `useState(a.b[0]…)` / `useState<T>(x[0]…)`, where x is
    // not an ALL_CAPS constant. A line above carrying `choice-ok:` and a reason
    // is an exemption (a fixed option list).
    const SEED = /useState(?:<[^>]*>)?\(\s*\(?\s*[\w.?]*?\b([a-z]\w*)\??\.?\[0\]/;
    const offenders: string[] = [];
    for (const f of files) {
      const lines = readFileSync(f, "utf8").split("\n");
      lines.forEach((l, i) => {
        const m = SEED.exec(l);
        if (!m) return;
        if (/choice-ok:\s*\S/.test(lines[i - 1] ?? "") || /choice-ok:\s*\S/.test(l)) return;
        offenders.push(`${path.relative(WEB, f)}:${i + 1}  ${l.trim().slice(0, 110)}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe("useChoice", () => {
  const ids = (...xs: string[]) => xs;

  it("starts on the first option, keeps a valid choice, and follows a changed list", () => {
    let list = ids();
    const { result, rerender } = renderHook(() => useChoice(list));
    expect(result.current[0]).toBe(""); // nothing to choose yet
    list = ids("a", "b"); // the first class was created on this page
    rerender();
    expect(result.current[0]).toBe("a"); // NOT "" while the box shows "a"
    act(() => result.current[1]("b"));
    expect(result.current[0]).toBe("b");
    list = ids("a", "c"); // "b" was deleted
    rerender();
    expect(result.current[0]).toBe("a");
  });

  it("honours a preferred default while it is an option", () => {
    const { result } = renderHook(() => useChoice(ids("TERM", "SESSION"), "SESSION"));
    expect(result.current[0]).toBe("SESSION");
    expect(validChoice("", ids("TERM"), "SESSION")).toBe("TERM");
    expect(validChoice("x", null)).toBe("");
  });
});
