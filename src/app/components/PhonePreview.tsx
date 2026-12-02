import { useEffect, useRef, useState } from "react";
import { useHost } from "../config";
import { useModalBehavior } from "./overlay";
import { Button, UiIcon } from "./ui";

/**
 * Shows the real public page in a phone frame. Two iframes swap on load so a refresh never flashes blank.
 */
export function PhonePreview({ handle, version }: { handle: string; version: number }) {
  const host = useHost();
  const [front, setFront] = useState(0);
  const [srcs, setSrcs] = useState(() => [`/${handle}?preview=1&v=${version}`, ""]);
  const pending = useRef<number | null>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      const back = 1 - front;
      pending.current = back;
      setSrcs((s) => {
        const next = [...s];
        next[back] = `/${handle}?preview=1&v=${version}`;
        return next;
      });
    }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, handle]);

  return (
    <div className="relative mx-auto aspect-[9/19] w-full max-w-[320px] overflow-hidden rounded-[44px] border-[10px] border-neutral-950 bg-neutral-950 shadow-[0_30px_80px_rgb(0_0_0/.18)]">
      <div className="absolute left-1/2 top-2 z-10 h-5 w-24 -translate-x-1/2 rounded-full bg-neutral-950" />
      {srcs.map((src, i) =>
        src ? (
          <iframe
            key={i}
            title={`Preview of ${host}/${handle}`}
            src={src}
            className="absolute inset-0 size-full rounded-[34px] bg-white transition-opacity duration-200"
            style={{ opacity: i === front ? 1 : 0, zIndex: i === front ? 1 : 0 }}
            onLoad={() => {
              if (pending.current === i) {
                pending.current = null;
                setFront(i);
              }
            }}
          />
        ) : null,
      )}
    </div>
  );
}

/** Phones: the real page, full screen, the way visitors see it. */
export function FullScreenPreview({ handle, version, onClose }: { handle: string; version: number; onClose: () => void }) {
  const host = useHost();
  const ref = useModalBehavior<HTMLDivElement>(true, onClose);
  return (
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Preview of your page" className="outline-none anim-up fixed inset-0 z-50 flex flex-col bg-white lg:hidden">
      <div className="flex h-14 shrink-0 items-center gap-3 border-b border-black/10 bg-[#f4f4f0] px-4">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-bold">Preview</div>
          <div className="truncate text-xs text-neutral-500">
            {host}/{handle}
          </div>
        </div>
        <a href={`/${handle}`} target="_blank" rel="noreferrer" className="inline-flex h-10 items-center gap-1.5 rounded-full px-3 text-sm font-semibold text-neutral-600 hover:bg-white">
          <UiIcon name="external" className="size-4" /> Open
        </a>
        <Button onClick={onClose}>Done</Button>
      </div>
      <iframe title={`Preview of ${host}/${handle}`} src={`/${handle}?preview=1&v=${version}`} className="w-full flex-1 border-0" />
    </div>
  );
}
