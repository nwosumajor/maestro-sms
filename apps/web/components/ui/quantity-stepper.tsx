"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { NumberInput } from "./number-input";

/**
 * A whole-number count with up/down arrows: an invoice line's quantity, a
 * number of copies. Never below `min` (1 by default) — the − arrow disables
 * there rather than letting a zero line or a negative charge exist.
 *
 * Typing still works, and the box may be EMPTY while somebody types (snapping
 * an emptied box straight back to 1 turned "clear, type 5" into 15); it
 * settles to `min` only when the field is left empty. ↑/↓ keys step as well.
 */
export function QuantityStepper({
  value,
  onChange,
  min = 1,
  max = 9999,
  label = "Quantity",
  className,
}: {
  value: number;
  onChange: (n: number) => void;
  min?: number;
  max?: number;
  label?: string;
  className?: string;
}) {
  const [draft, setDraft] = React.useState(String(value));
  React.useEffect(() => { setDraft(String(value)); }, [value]);
  const clamp = (n: number) => Math.min(max, Math.max(min, Math.trunc(n)));
  // The value as of the LAST change, not the last render: two quick clicks
  // land before React re-renders, and reading `value` would count them once.
  const latest = React.useRef(value);
  React.useEffect(() => { latest.current = value; }, [value]);
  const emit = (n: number) => { latest.current = n; onChange(n); };
  const step = (d: number) => { const n = clamp(latest.current + d); setDraft(String(n)); emit(n); };

  return (
    <div
      className={cn(
        "inline-flex h-10 items-stretch overflow-hidden rounded-lg border border-input bg-card shadow-xs focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/35",
        className,
      )}
    >
      <span className="flex items-center pl-2 text-xs text-muted-foreground" aria-hidden>×</span>
      <NumberInput
        aria-label={label}
        min={min}
        max={max}
        value={draft}
        onChange={(e) => {
          const digits = e.target.value.replace(/[^0-9]/g, "").slice(0, String(max).length);
          setDraft(digits);
          if (digits !== "" && Number(digits) >= min) emit(clamp(Number(digits)));
        }}
        onBlur={() => { const n = clamp(Number(draft) || min); setDraft(String(n)); emit(n); }}
        onKeyDown={(e) => {
          if (e.key === "ArrowUp") { e.preventDefault(); step(1); }
          if (e.key === "ArrowDown") { e.preventDefault(); step(-1); }
        }}
        className="h-full w-11 rounded-none border-0 bg-transparent px-1 text-center tabular-nums shadow-none focus-visible:ring-0"
      />
      <span className="flex flex-col border-l border-input">
        <button
          type="button"
          aria-label={`Increase ${label.toLowerCase()}`}
          disabled={value >= max}
          onClick={() => step(1)}
          className="flex flex-1 items-center justify-center px-2 text-xs leading-none text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
        >
          ▲
        </button>
        <button
          type="button"
          aria-label={`Decrease ${label.toLowerCase()}`}
          disabled={value <= min}
          onClick={() => step(-1)}
          className="flex flex-1 items-center justify-center border-t border-input px-2 text-xs leading-none text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
        >
          ▼
        </button>
      </span>
    </div>
  );
}
