/**
 * Every password field can be shown and hidden with an eye.
 *
 * Nine password fields lived in five components; the step-up dialog had a
 * text "Show" toggle and the other eight had none, so a new password could only
 * be checked by failing to sign in with it. They all use `PasswordInput` now,
 * and the scan below fails the build on a bare `type="password"` anywhere else —
 * a new form gets the eye without anyone remembering to add it.
 */
import * as React from "react";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { render, screen, fireEvent } from "@testing-library/react";
import { PasswordInput } from "@/components/ui/password-input";

const WEB = join(__dirname, "../..");
const HOME = join(WEB, "components/ui/password-input.tsx");

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (e === "node_modules" || e === ".next" || e === "__tests__") continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (p.endsWith(".tsx")) out.push(p);
  }
  return out;
}

describe("the password eye", () => {
  it("starts masked, shows on the eye, hides again — and never submits the form", () => {
    const onSubmit = jest.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <PasswordInput aria-label="Password" defaultValue="s3cret!" />
      </form>,
    );
    const field = screen.getByLabelText("Password") as HTMLInputElement;
    expect(field.type).toBe("password");

    const eye = screen.getByRole("button", { name: "Show password" });
    expect(eye).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(eye);
    expect(field.type).toBe("text");
    expect(field.value).toBe("s3cret!");

    const hide = screen.getByRole("button", { name: "Hide password" });
    expect(hide).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(hide);
    expect(field.type).toBe("password");
    // A <button> in a form submits by default; this one must not.
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("names what it reveals — the step-up dialog asks for a code as well as a password", () => {
    render(<PasswordInput aria-label="2FA code" revealNoun="code" />);
    expect(screen.getByRole("button", { name: "Show code" })).toBeInTheDocument();
  });

  it("keeps the field's own attributes — autofill hints reach the input", () => {
    render(<PasswordInput aria-label="Password" autoComplete="new-password" required minLength={8} />);
    const field = screen.getByLabelText("Password");
    expect(field).toHaveAttribute("autocomplete", "new-password");
    expect(field).toBeRequired();
    expect(field).toHaveAttribute("minlength", "8");
  });

  it("is the ONLY way a password field is drawn", () => {
    const files = sources(join(WEB, "components")).concat(sources(join(WEB, "app")));
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain(HOME);
    const bare = files
      .filter((f) => f !== HOME)
      .filter((f) => /type=(?:"password"|\{[^}]*["']password["'])/.test(readFileSync(f, "utf8")))
      .map((f) => f.slice(WEB.length + 1));
    expect(bare).toEqual([]);
  });
});
