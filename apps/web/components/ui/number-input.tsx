"use client";

import * as React from "react";
import { Input } from "./input";

// =============================================================================
// NumberInput — the ONE field for an amount, a rate or a count
// =============================================================================
// A field for a number must not accept anything that is not one. The browser's
// own `type="number"` is not that control: it lets `e`, `+` and `-` through
// (`1e5` is a valid number to it), Firefox accepts letters outright, and
// `inputMode="decimal"` is only a keyboard HINT — the field takes any text.
// Worse than the typo is what it became: `Number("2,0OO")` is NaN, which the
// take-rate form turned into "no cap" and a flat fee of 0, silently.
//
// So: a text field that KEEPS ONLY digits (and, where `decimals > 0`, one
// decimal point with at most that many places) as it is typed AND pasted,
// shows the numeric keypad on a phone, and reports `min`/`max` to the form's
// own validation, so an out-of-range value blocks Save with the browser's
// message instead of reaching the server.
//
// Thousands separators typed or pasted ("50,000") are dropped, never read as
// a decimal point. Negative numbers are not accepted: no field here takes one.
// Gate: lib/__tests__/number-fields-take-only-numbers.test.ts.
// =============================================================================

type Props = Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "inputMode" | "min" | "max" | "step"> & {
  /** Places after the decimal point. 0 (the default) = whole numbers only. */
  decimals?: number;
  min?: number | string;
  max?: number | string;
};

/** Keep only what a non-negative number with `decimals` places can contain. */
export function keepNumber(raw: string, decimals: number): string {
  const cleaned = raw.replace(decimals > 0 ? /[^0-9.]/g : /[^0-9]/g, "");
  if (decimals <= 0) return cleaned;
  const dot = cleaned.indexOf(".");
  if (dot === -1) return cleaned;
  const whole = cleaned.slice(0, dot);
  const frac = cleaned.slice(dot + 1).replace(/\./g, "").slice(0, decimals);
  return `${whole}.${frac}`;
}

/** Why `value` is out of range, or "" when it is fine (an empty field is the form's `required` to judge). */
export function rangeProblem(value: string, min?: number | string, max?: number | string): string {
  if (value === "" || value === ".") return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return "Enter a number.";
  if (min !== undefined && min !== "" && n < Number(min)) return `Must be at least ${min}.`;
  if (max !== undefined && max !== "" && n > Number(max)) return `Must be no more than ${max}.`;
  return "";
}

export const NumberInput = React.forwardRef<HTMLInputElement, Props>(
  ({ decimals = 0, min, max, onChange, value, ...props }, ref) => {
    const inner = React.useRef<HTMLInputElement | null>(null);
    React.useImperativeHandle(ref, () => inner.current as HTMLInputElement);

    // The range is reported to the FORM (so Save is blocked with a message),
    // re-checked whenever the value changes from either side.
    const shown = value === undefined || value === null ? undefined : String(value);
    React.useEffect(() => {
      const el = inner.current;
      if (el) el.setCustomValidity(rangeProblem(el.value, min, max));
    }, [shown, min, max]);

    return (
      <Input
        {...props}
        ref={inner}
        type="text"
        inputMode={decimals > 0 ? "decimal" : "numeric"}
        autoComplete="off"
        value={value}
        aria-invalid={shown !== undefined && rangeProblem(shown, min, max) !== "" ? true : props["aria-invalid"]}
        onChange={(e) => {
          const kept = keepNumber(e.target.value, decimals);
          // Rewrite the event's value so every caller's `e.target.value`
          // handler — there are ninety of them — receives the cleaned number.
          if (kept !== e.target.value) e.target.value = kept;
          e.target.setCustomValidity(rangeProblem(kept, min, max));
          onChange?.(e);
        }}
      />
    );
  },
);
NumberInput.displayName = "NumberInput";
