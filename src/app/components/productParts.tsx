import { type ReactNode, useCallback, useEffect, useState } from "react";
import { api, type Mutate, type PageView } from "../api";
import { CONFLICT, saveOrReload } from "../selling";
import type { UploadHooks } from "../uploads";
import { useFlushOnClose } from "./saveOnClose";
import { Button, cx, inputClass, useToast } from "./ui";

/** The editor's mutate for product writes: a write that clashes with another change (409) shows the latest page instead. */
export function useProductMutate(mutate: Mutate): Mutate {
  const toast = useToast();
  return useCallback(
    async (fn, success) => {
      let problem: string | null = null;
      const ok = await mutate(async () => {
        const r = await saveOrReload(fn, api.page);
        problem = r.problem;
        return r.page;
      });
      if (problem) {
        toast(problem, "error");
        return false;
      }
      if (ok && success) toast(success);
      return ok;
    },
    [mutate, toast],
  );
}

/** What a finished (or clashing) file upload does: show the page it returns, or the latest page after a clash. */
export function uploadHooks(mutate: Mutate, toast: (text: string, tone?: "info" | "error") => void, done: string): UploadHooks {
  return {
    deliver: (page: PageView) => mutate(async () => page, done),
    conflict: async () => {
      await mutate(() => api.page());
      toast(CONFLICT, "error");
    },
  };
}

export function Counter({ value, max }: { value: string; max: number }) {
  return <span className={cx("text-xs tabular-nums", value.length > max * 0.9 ? "text-amber-700" : "text-neutral-400")}>{`${value.length}/${max}`}</span>;
}

export function FieldError({ children }: { children: ReactNode }) {
  return <span className="text-xs font-semibold text-red-600">{children}</span>;
}

/** A dollar amount: "$" in front, a number keyboard on phones, the error under it. */
export function MoneyInput({ label, value, onChange, onBlur, error, placeholder, hint, id }: { label: string; value: string; onChange: (v: string) => void; onBlur?: () => void; error?: string | null; placeholder?: string; hint?: string; id?: string }) {
  return (
    <label className="grid content-start gap-1 text-xs font-semibold text-neutral-600">
      {label}
      <span className="relative">
        <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-base text-neutral-500 sm:text-[15px]">$</span>
        <input
          id={id}
          className={cx(inputClass, "pl-7 tabular-nums", error && "ring-2 ring-red-500 focus:ring-red-500")}
          value={value}
          inputMode="decimal"
          autoComplete="off"
          placeholder={placeholder}
          aria-invalid={error ? true : undefined}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        />
      </span>
      {error ? <FieldError>{error}</FieldError> : hint ? <span className="font-normal text-neutral-500">{hint}</span> : null}
    </label>
  );
}

/**
 * A field that saves when it loses focus, and when its sheet closes (saveOnClose). `check` returns what's wrong with
 * the typed value; then nothing is sent and the error shows. A refused save puts the saved value back.
 */
export function BlurField({
  label,
  value,
  onSave,
  check,
  multiline,
  max,
  required,
  placeholder,
  hint,
  money,
  id,
  inputMode,
  transform,
  mono,
}: {
  label: string;
  value: string;
  onSave: (v: string) => Promise<boolean>;
  check?: (v: string) => string | null;
  multiline?: boolean;
  max?: number;
  required?: boolean;
  placeholder?: string;
  hint?: ReactNode;
  money?: boolean;
  id?: string;
  inputMode?: "numeric" | "decimal";
  transform?: (v: string) => string;
  mono?: boolean;
}) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setDraft(value);
    setError(null);
  }, [value]);
  const dirty = draft.trim() !== value && (!required || draft.trim() !== "");
  const save = async () => {
    if (!dirty) {
      setDraft(value);
      setError(null);
      return true;
    }
    const problem = check?.(draft.trim()) ?? null;
    setError(problem);
    if (problem) return false;
    const ok = await onSave(draft.trim());
    if (!ok) setDraft(value);
    return ok;
  };
  useFlushOnClose(dirty, save);
  const change = (v: string) => {
    setDraft(transform ? transform(v) : v);
    if (error) setError(null);
  };
  if (money) return <MoneyInput id={id} label={label} value={draft} onChange={change} onBlur={() => void save()} error={error} hint={typeof hint === "string" ? hint : undefined} />;
  const props = {
    id,
    value: draft,
    maxLength: max,
    placeholder,
    inputMode,
    "aria-invalid": error ? true : undefined,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => change(e.target.value),
    onBlur: () => void save(),
  };
  return (
    <label className="grid gap-1 text-xs font-semibold text-neutral-600">
      <span className="flex justify-between gap-3">
        {label}
        {max && multiline && <Counter value={draft} max={max} />}
      </span>
      {multiline ? (
        <textarea {...props} className={cx(inputClass, "min-h-28", error && "ring-2 ring-red-500")} />
      ) : (
        <input {...props} className={cx(inputClass, mono && "font-mono", error && "ring-2 ring-red-500")} autoCapitalize={mono ? "none" : undefined} spellCheck={mono ? false : undefined} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
      )}
      {error ? <FieldError>{error}</FieldError> : hint ? <span className="font-normal text-neutral-500">{hint}</span> : null}
    </label>
  );
}

/** A row of choices like Segmented, but its labels may wrap, so three fit on a 360px phone. */
export function Choice<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="grid auto-cols-fr grid-flow-col gap-1 rounded-2xl bg-neutral-100 p-1">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cx("min-h-10 rounded-xl px-2 py-1.5 text-sm font-semibold leading-tight transition", value === o.value ? "bg-white text-neutral-950 shadow-sm" : "text-neutral-500 hover:text-neutral-900")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Save and Cancel for a section, shown only while it has edits. */
export function SectionActions({ dirty, onCancel, onSave, busy }: { dirty: boolean; onCancel: () => void; onSave: () => void; busy?: boolean }) {
  if (!dirty) return null;
  return (
    <div className="flex justify-end gap-2">
      <Button variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
      <Button disabled={busy} onClick={onSave}>
        {busy ? "Saving…" : "Save"}
      </Button>
    </div>
  );
}
