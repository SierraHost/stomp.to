import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { closeOverlay, openOverlay, useLocation } from "../router";
import { followVisibleArea, lockScroll } from "../scrollLock";
import { Button, cx, UiIcon } from "./ui";

const DESKTOP = "(min-width: 1024px)";

/** True at 1024px and wider: the sidebar, inline sheets and the phone preview column. */
export function useIsDesktop(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mq = window.matchMedia(DESKTOP);
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    },
    () => window.matchMedia(DESKTOP).matches,
    () => false,
  );
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Modal behavior while `active`: the page underneath stays exactly where it was (scrollLock), Escape closes,
 * focus moves inside and Tab stays there, and focus goes back where it was on close.
 */
export function useModalBehavior<T extends HTMLElement>(active: boolean, onClose: () => void) {
  const ref = useRef<T>(null);
  const close = useRef(onClose);
  close.current = onClose;
  // A layout effect, so the page is let go (and put back where it was) before a section change scrolls it.
  useLayoutEffect(() => {
    if (!active) return;
    const unlock = lockScroll();
    const unfollow = followVisibleArea();
    return () => {
      unfollow();
      unlock();
    };
  }, [active]);
  useEffect(() => {
    if (!active) return;
    const before = document.activeElement as HTMLElement | null;
    const box = ref.current;
    // With a mouse, focus the first field. On touch screens focus the panel itself, so the keyboard
    // doesn't jump up over a sheet the person only opened to look at.
    const field = window.matchMedia("(pointer: fine)").matches ? box?.querySelector<HTMLElement>("input, textarea, select") : null;
    (field ?? box)?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close.current();
      }
      if (e.key !== "Tab" || !box) return;
      const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      const [head, tail] = [items[0]!, items[items.length - 1]!];
      if (e.shiftKey && document.activeElement === head) {
        e.preventDefault();
        tail.focus();
      } else if (!e.shiftKey && document.activeElement === tail) {
        e.preventDefault();
        head.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, [active]);
  return ref;
}

/**
 * A sheet: full screen on phones, an inline panel (in the preview column) on desktop. One tree in both
 * cases, so typing survives a resize across the breakpoint.
 */
export function Sheet({ title, onDone, children, back }: { title: string; onDone: () => void; children: ReactNode; back?: () => void }) {
  const desktop = useIsDesktop();
  const ref = useModalBehavior<HTMLElement>(!desktop, onDone);
  // On desktop the sheet is an inline panel, not a modal, but Escape still closes it (unless a modal is open on top).
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    if (!desktop) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector('[aria-modal="true"]')) done.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [desktop]);
  return (
    <section
      ref={ref}
      tabIndex={-1}
      role={desktop ? "region" : "dialog"}
      aria-modal={desktop ? undefined : true}
      aria-label={title}
      className={cx(
        "flex flex-col bg-white outline-none",
        desktop
          ? "anim-fade max-h-[calc(100dvh-7.5rem)] overflow-hidden rounded-3xl shadow-[0_1px_2px_rgb(0_0_0/.04),0_8px_30px_rgb(0_0_0/.06)] ring-1 ring-black/5"
          : // The visible area (above the keyboard, when it's open), not the whole screen.
            "anim-up fixed inset-x-0 top-[var(--vv-top,0px)] z-50 h-[var(--vv-height,100dvh)]",
      )}
    >
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-black/5 pl-2 pr-3">
        {back ? (
          <button type="button" onClick={back} aria-label="Back" className="grid size-11 place-items-center rounded-full text-neutral-600 hover:bg-neutral-100">
            <UiIcon name="chevronLeft" className="size-5" />
          </button>
        ) : (
          <span className="w-2" />
        )}
        <h2 className="min-w-0 flex-1 truncate text-base font-bold tracking-tight">{title}</h2>
        <Button onClick={onDone}>Done</Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:p-5">{children}</div>
    </section>
  );
}

/**
 * A drawer: slides up from the bottom on phones. On desktop it is a centered modal, a popover under
 * the top bar's right side, or nothing ("none", for phone-only drawers like More).
 */
export function Drawer({ label, open, onClose, desktop: onDesktop, children, wide }: { label: string; open: boolean; onClose: () => void; desktop: "modal" | "popover" | "none"; children: ReactNode; wide?: boolean }) {
  const desktop = useIsDesktop();
  const shown = open && !(desktop && onDesktop === "none");
  const ref = useModalBehavior<HTMLDivElement>(shown, onClose);
  const drag = useRef<{ y: number; dy: number } | null>(null);
  if (!shown) return null;

  const onDown = (e: React.PointerEvent) => {
    drag.current = { y: e.clientY, dy: 0 };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    if (!drag.current || !ref.current) return;
    drag.current.dy = Math.max(0, e.clientY - drag.current.y);
    ref.current.style.transform = `translateY(${drag.current.dy}px)`;
  };
  const onUp = () => {
    const dy = drag.current?.dy ?? 0;
    drag.current = null;
    if (ref.current) ref.current.style.transform = "";
    if (dy > 80) onClose();
  };

  if (desktop && onDesktop === "popover") {
    return (
      <div className="fixed inset-0 z-50">
        <button type="button" aria-label="Close" tabIndex={-1} className="absolute inset-0 cursor-default" onClick={onClose} />
        <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label} className="anim-fade absolute right-4 top-[4.5rem] max-h-[calc(100dvh-6rem)] w-[400px] overflow-y-auto overflow-x-hidden rounded-3xl bg-white p-5 shadow-2xl ring-1 ring-black/10">
          {children}
        </div>
      </div>
    );
  }

  return (
    // Phones: sits on the visible area, so it rises above the keyboard when a field has focus.
    <div className="fixed inset-x-0 top-[var(--vv-top,0px)] z-50 flex h-[var(--vv-height,100dvh)] items-end justify-center lg:inset-y-0 lg:h-auto lg:items-start lg:pt-20">
      <button type="button" aria-label="Close" tabIndex={-1} className="anim-fade absolute inset-0 cursor-default bg-neutral-950/40" onClick={onClose} />
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className={cx(
          "relative flex max-h-[calc(var(--vv-height,100dvh)*.88)] w-full flex-col overflow-hidden bg-white shadow-2xl outline-none",
          "anim-drawer rounded-t-3xl pb-[env(safe-area-inset-bottom)] lg:anim-up lg:max-h-[calc(100dvh-8rem)] lg:rounded-3xl lg:pb-0",
          wide ? "lg:w-[min(760px,92vw)]" : "lg:w-[min(520px,92vw)]",
        )}
      >
        <div className="flex shrink-0 justify-center pb-1 pt-2 lg:hidden" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} style={{ touchAction: "none" }}>
          <span className="h-1.5 w-10 rounded-full bg-neutral-300" />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-4 pb-5 pt-1 lg:p-6">{children}</div>
      </div>
    </div>
  );
}

/**
 * "Are you sure?" inside the editor (never window.confirm): a drawer on phones, a small modal on desktop, its open
 * state in a history entry (useDrawerFlag) so Back closes it. It renders into the body, so it covers sticky panels.
 * The action runs once the confirm has closed, so it can close a sheet behind it too.
 */
export function Confirm({
  name,
  open,
  setOpen,
  title,
  children,
  action,
  danger,
  onConfirm,
}: {
  name: string;
  open: boolean;
  setOpen: (open: boolean) => void;
  title: string;
  children?: ReactNode;
  action: string;
  danger?: boolean;
  onConfirm: () => void;
}) {
  // A second tap before the drawer goes away does nothing (it would send the action twice).
  const started = useRef(false);
  useEffect(() => {
    if (open) started.current = false;
  }, [open]);
  const confirm = () => {
    if (started.current) return;
    started.current = true;
    let done = false;
    const run = () => {
      if (done) return;
      done = true;
      window.removeEventListener("popstate", run);
      onConfirm();
    };
    window.addEventListener("popstate", run);
    setOpen(false);
    // Closing replaces the entry (synchronous popstate) or goes back (a popstate soon after); never wait longer.
    setTimeout(run, 500);
  };
  return createPortal(
    <Drawer label={title} open={open} onClose={() => setOpen(false)} desktop="modal">
      <div data-confirm={name}>
        <h2 className="break-words text-lg font-bold tracking-tight">{title}</h2>
        {children && <div className="mt-1.5 break-words text-[15px] leading-relaxed text-neutral-600">{children}</div>}
        <div className="mt-6 grid gap-2 sm:flex sm:justify-end">
          <Button size="lg" className={cx("sm:order-2", danger && "bg-red-600 hover:bg-red-700")} onClick={confirm}>
            {action}
          </Button>
          <Button size="lg" variant="secondary" className="sm:order-1" onClick={() => setOpen(false)}>
            Cancel
          </Button>
        </div>
      </div>
    </Drawer>,
    document.body,
  );
}

/** A drawer's open state, kept in a history entry so Back closes it. */
export function useDrawerFlag(name: string): [boolean, (open: boolean) => void] {
  const { path, state } = useLocation();
  const open = typeof state === "object" && state !== null && (state as { drawer?: unknown }).drawer === name;
  const set = useCallback(
    (next: boolean) => {
      if (next && !open) openOverlay(undefined, { drawer: name });
      if (!next && open) closeOverlay(path);
    },
    [name, open, path],
  );
  return [open, set];
}
