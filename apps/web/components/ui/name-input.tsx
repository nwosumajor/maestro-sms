"use client";

import * as React from "react";
import { PERSON_NAME_RULE, stripPersonNameInput } from "@sms/types";
import { Input } from "@/components/ui/input";

/**
 * The input for a PERSON's name. Digits and symbols are dropped as they are
 * typed or pasted, and the field says why for a moment, so a "2" never reaches
 * the record and nobody is left wondering why a key did nothing.
 *
 * Letters in any script, tone marks, spaces, - ' ’ and . are kept — "letters
 * only" would refuse Adéwálé, Ade-Bello and O'Brien (see `person-name.ts`).
 * The API applies the same rule; this is the friendly half of it.
 *
 * Drop-in for `<Input>`: `onChange` receives the event with the CLEANED value
 * already in `e.target.value`, so existing `set(field)` handlers work unchanged.
 */
export const NameInput = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ onChange, ...props }, ref) => {
    const [hint, setHint] = React.useState(false);
    const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    React.useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

    const handle = (e: React.ChangeEvent<HTMLInputElement>) => {
      const el = e.target;
      const { value, removed } = stripPersonNameInput(el.value);
      if (removed > 0) {
        // Keep the caret where the user was typing, minus what was dropped before it.
        const caret = el.selectionStart ?? value.length;
        const before = stripPersonNameInput(el.value.slice(0, caret)).value.length;
        el.value = value;
        try { el.setSelectionRange(before, before); } catch { /* not a text input */ }
        setHint(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setHint(false), 4000);
      }
      onChange?.(e);
    };

    return (
      <>
        <Input ref={ref} spellCheck={false} {...props} onChange={handle} />
        {hint && (
          <p role="status" className="text-xs text-amber-600 dark:text-amber-400">
            {PERSON_NAME_RULE}
          </p>
        )}
      </>
    );
  },
);
NameInput.displayName = "NameInput";
