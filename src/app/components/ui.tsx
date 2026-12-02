import { createContext, type ReactNode, useCallback, useContext, useState } from "react";
import type { Icon } from "../../shared/platforms";

export function cx(...classes: (string | false | null | undefined)[]) {
  return classes.filter(Boolean).join(" ");
}

/** Brand or generic glyph from the shared platform registry. */
export function PlatformIcon({ icon, className = "size-5" }: { icon: Icon; className?: string }) {
  return icon.stroke ? (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={icon.d} />
    </svg>
  ) : (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d={icon.d} />
    </svg>
  );
}

const UI_PATHS = {
  grip: "M9 5h.01M9 12h.01M9 19h.01M15 5h.01M15 12h.01M15 19h.01",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z",
  eyeOff: "M3 3l18 18M10.6 10.6a3 3 0 0 0 4.2 4.2M9.9 5.1A10.8 10.8 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.2M6.6 6.6A17.4 17.4 0 0 0 2 12s3.5 7 10 7a9.9 9.9 0 0 0 5.4-1.6",
  plus: "M12 5v14M5 12h14",
  copy: "M8 8h11v11H8Z M5 16V5h11",
  check: "M5 12.5l4.5 4.5L19 7.5",
  external: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
  x: "M6 6l12 12M18 6L6 18",
  link: "M10 13.5a4 4 0 0 0 5.7.3l3-3a4 4 0 0 0-5.7-5.7l-1.4 1.4 M14 10.5a4 4 0 0 0-5.7-.3l-3 3a4 4 0 0 0 5.7 5.7l1.4-1.4",
  heading: "M6 4v16M18 4v16M6 12h12",
  play: "M8 5.5v13l11-6.5Z",
  sparkles: "M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8Z M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8Z",
  chart: "M4 20V10M10 20V4M16 20v-7M22 20H2",
  plug: "M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0Z M12 17v5",
  logout: "M15 4h4v16h-4M10 8l-4 4 4 4M6 12h11",
  download: "M12 4v11M7 10l5 5 5-5M5 20h14",
  phone: "M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z M11 18h2",
  more: "M4 12a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0Z M10.5 12a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0Z M17 12a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0Z",
  question: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18Z M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5v.7 M12 17h.01",
  image: "M4 5h16v14H4Z M4 16l5-5 4 4 3-3 4 4 M15.5 8.5h.01",
  camera: "M4 8h3l2-3h6l2 3h3v11H4Z M12 10.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z",
  upload: "M12 16V5M7 10l5-5 5 5M5 20h14",
  music: "M9 18V5l11-2v13 M9 18a3 3 0 1 1-6 0a3 3 0 0 1 6 0Z M20 16a3 3 0 1 1-6 0a3 3 0 0 1 6 0Z",
  star: "M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9Z",
  clock: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18Z M12 7.5V12l3 2",
  book: "M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5Z M5 19.5A1.5 1.5 0 0 0 6.5 21H19v-3 M9 7h6",
  feed: "M5 5a14 14 0 0 1 14 14 M5 11a8 8 0 0 1 8 8 M6 18.5h.01",
  grid: "M4 4h7v7H4Z M13 4h7v7h-7Z M4 13h7v7H4Z M13 13h7v7h-7Z",
  palette: "M12 3a9 9 0 1 0 0 18c1 0 1.5-.8 1.5-1.6 0-1.2-1-1.6-1-2.6 0-.9.7-1.6 1.6-1.6H16a5 5 0 0 0 5-5c0-4-4-7.2-9-7.2Z M7.5 11h.01 M10.5 7.5h.01 M15 7.5h.01",
  bag: "M5 8h14l-1.2 12.2a1 1 0 0 1-1 .8H7.2a1 1 0 0 1-1-.8L5 8Z M9 8V6.5a3 3 0 0 1 6 0V8",
  contact: "M12 3.5a4 4 0 1 0 0 8a4 4 0 0 0 0-8Z M4 21c0-4 3.6-7 8-7s8 3 8 7",
  users: "M9 4.5a3.5 3.5 0 1 0 0 7a3.5 3.5 0 0 0 0-7Z M2.5 20a6.5 6.5 0 0 1 13 0 M16 4.5a3.5 3.5 0 0 1 0 7 M18 14.5a6.5 6.5 0 0 1 3.5 5.5",
  settings: "M12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6Z M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.8 1.2V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3.1 14H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10 3.1V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.7 1.7 0 0 0 20.9 10H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z",
  share: "M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7 M12 3v12 M7 8l5-5 5 5",
  search: "M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14Z M20 20l-3.5-3.5",
  chevronRight: "M9 6l6 6-6 6",
  chevronLeft: "M15 6l-6 6 6 6",
  help: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18Z M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5v.7 M12 17h.01",
  receipt: "M6 3h12v18l-2-1.5L14 21l-2-1.5L10 21l-2-1.5L6 21Z M9.5 8h5 M9.5 12h5 M9.5 16h3",
  calendar: "M4 6h16v14H4Z M4 10h16 M8 3v5 M16 3v5",
  box: "M12 3l8 4.5v9L12 21l-8-4.5v-9Z M4 7.5l8 4.5 8-4.5 M12 12v9",
  coffee: "M4 9h12v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5Z M16 11h1.5a2.5 2.5 0 0 1 0 5H16 M8 3v3 M12 3v3",
  tag: "M3 12V4h8l10 10-8 8Z M7.5 8.5h.01",
  file: "M6 3h8l4 4v14H6Z M14 3v4h4",
  mail: "M4 6h16v12H4Z M4 7l8 6 8-6",
  key: "M8 11a4 4 0 1 0 0 8a4 4 0 0 0 0-8Z M10.8 12.2L20 3 M16.5 6.5l2.5 2.5 M14 9l2 2",
} as const;

export type UiIconName = keyof typeof UI_PATHS;

export function UiIcon({ name, className = "size-5" }: { name: UiIconName; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={UI_PATHS[name]} />
    </svg>
  );
}

export function Logo({ className = "", markOnly = false }: { className?: string; markOnly?: boolean }) {
  return (
    <span className={cx("inline-flex items-center gap-2 font-extrabold tracking-tight", className)}>
      <svg viewBox="0 0 64 64" className="size-7" aria-hidden>
        <rect width="64" height="64" rx="16" fill="#111" />
        <path d="M20 42c4 4 20 4 24-2 3-5-2-8-12-9-9-1-12-4-9-8 4-5 17-4 21 1" fill="none" stroke="#c6ff3d" strokeWidth="7" strokeLinecap="round" />
      </svg>
      {!markOnly && "stomp.to"}
    </span>
  );
}

type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "ghost" | "danger"; size?: "sm" | "md" | "lg" };

export function Button({ variant = "primary", size = "md", className, ...props }: ButtonProps) {
  return (
    <button
      {...props}
      className={cx(
        "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full font-semibold transition active:scale-[.98] disabled:opacity-50 disabled:pointer-events-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-black",
        size === "sm" && "h-8 px-3 text-sm",
        size === "md" && "h-10 px-4 text-sm",
        size === "lg" && "h-12 px-6 text-base",
        variant === "primary" && "bg-neutral-950 text-white hover:bg-neutral-800",
        variant === "secondary" && "bg-neutral-100 text-neutral-900 hover:bg-neutral-200",
        variant === "ghost" && "text-neutral-600 hover:bg-neutral-100 hover:text-neutral-950",
        variant === "danger" && "text-red-600 hover:bg-red-50",
        className,
      )}
    />
  );
}

export function Card({ title, description, action, children, className }: { title?: string; description?: string; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx("rounded-3xl bg-white p-5 shadow-[0_1px_2px_rgb(0_0_0/.04),0_8px_30px_rgb(0_0_0/.04)] ring-1 ring-black/5 sm:p-6", className)}>
      {(title || action) && (
        <header className="mb-4 flex items-start justify-between gap-4">
          <div>
            {title && <h2 className="text-base font-bold tracking-tight">{title}</h2>}
            {description && <p className="mt-0.5 text-sm text-neutral-500">{description}</p>}
          </div>
          {action}
        </header>
      )}
      {children}
    </section>
  );
}

export const inputClass =
  "w-full rounded-xl border-0 bg-neutral-100 px-3.5 py-2.5 text-base text-neutral-950 placeholder:text-neutral-400 outline-none ring-1 ring-transparent transition focus:bg-white focus:ring-2 focus:ring-neutral-950 sm:text-[15px]";

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx("relative h-6 w-10 shrink-0 rounded-full transition disabled:opacity-40", checked ? "bg-neutral-950" : "bg-neutral-300")}
    >
      <span className={cx("absolute top-0.5 size-5 rounded-full bg-white shadow transition-all", checked ? "left-[18px]" : "left-0.5")} />
    </button>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex w-full rounded-full bg-neutral-100 p-1">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cx("flex-1 whitespace-nowrap rounded-full px-3 py-1.5 text-sm font-semibold transition", value === o.value ? "bg-white text-neutral-950 shadow-sm" : "text-neutral-500 hover:text-neutral-900")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function CopyButton({ text, label = "Copy", className }: { text: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="secondary"
      size="sm"
      className={className}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      <UiIcon name={copied ? "check" : "copy"} className="size-4" />
      {copied ? "Copied" : label}
    </Button>
  );
}

type Toast = { id: number; text: string; tone: "info" | "error" };
const ToastContext = createContext<(text: string, tone?: Toast["tone"]) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const show = useCallback((text: string, tone: Toast["tone"] = "info") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3500);
  }, []);
  return (
    <ToastContext.Provider value={show}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-5 z-50 flex flex-col items-center gap-2 px-4" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={cx("rounded-full px-4 py-2.5 text-sm font-semibold shadow-lg", t.tone === "error" ? "bg-red-600 text-white" : "bg-neutral-950 text-white")}>
            {t.text}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);

/** A section's title row. Phones show the title in the top bar instead, so only the action shows there. */
export function SectionHeader({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="flex items-end justify-between gap-3">
      <div className="hidden min-w-0 lg:block">
        <h1 className="text-2xl font-extrabold tracking-tight">{title}</h1>
        {description && <p className="mt-0.5 text-sm text-neutral-500">{description}</p>}
      </div>
      {action}
    </div>
  );
}
