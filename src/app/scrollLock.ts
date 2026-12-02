/**
 * Keeps the page under an open sheet or drawer from moving. iPhone Safari still scrolls an overflow:hidden page
 * when a field gets focus or the keyboard opens, so the page is pinned in place with position:fixed at its scroll
 * offset, and put back exactly where it was when the last sheet closes. Counted, so a confirm over a sheet shares
 * the one lock.
 */
let locks = 0;
let saved: { y: number; style: string | null } = { y: 0, style: null };

export const isScrollLocked = () => locks > 0;

/** Pins the page; call the returned function (once) to let it go. */
export function lockScroll(): () => void {
  if (locks++ === 0) {
    const body = document.body;
    saved = { y: window.scrollY, style: body.getAttribute("style") };
    Object.assign(body.style, { position: "fixed", top: `-${saved.y}px`, left: "0", right: "0", width: "100%", overflow: "hidden" });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--locks > 0) return;
    const body = document.body;
    if (saved.style === null) body.removeAttribute("style");
    else body.setAttribute("style", saved.style);
    window.scrollTo(0, saved.y);
  };
}

/**
 * Scrolls the page, or, while a sheet pins it, moves where it'll be put back. A section change can open a sheet in the
 * same step (Sales → Open a product); the pinned page can't scroll, so the section's place is kept for when it closes.
 */
export function scrollPageTo(y: number) {
  if (locks === 0) return window.scrollTo(0, y);
  saved.y = y;
  document.body.style.top = `-${y}px`;
}

/**
 * While the on-screen keyboard is open, what's visible is smaller than the screen. Sheets and drawers on phones size
 * themselves to the visible area (--vv-top and --vv-height on <html>), so Done stays on screen and the fields scroll
 * inside the sheet instead of the whole screen sliding around. Counted like the lock.
 */
let watchers = 0;
let stopWatching: (() => void) | null = null;

export function followVisibleArea(): () => void {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  if (watchers++ === 0) {
    const root = document.documentElement.style;
    let frame = 0;
    let height = vv.height;
    const update = () => {
      frame = 0;
      root.setProperty("--vv-top", `${Math.round(vv.offsetTop)}px`);
      root.setProperty("--vv-height", `${Math.round(vv.height)}px`);
      // When the keyboard opens, the field being typed in stays in view as the sheet gets shorter.
      const shrank = vv.height < height - 1;
      height = vv.height;
      const field = document.activeElement;
      if (shrank && field instanceof HTMLElement && field.closest('[aria-modal="true"]') && /^(INPUT|TEXTAREA|SELECT)$/.test(field.tagName)) {
        field.scrollIntoView({ block: "nearest" });
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
    stopWatching = () => {
      if (frame) cancelAnimationFrame(frame);
      vv.removeEventListener("resize", schedule);
      vv.removeEventListener("scroll", schedule);
      root.removeProperty("--vv-top");
      root.removeProperty("--vv-height");
    };
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--watchers > 0) return;
    stopWatching?.();
    stopWatching = null;
  };
}
