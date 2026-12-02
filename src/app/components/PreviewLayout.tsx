import type { ReactNode } from "react";
import { useIsDesktop } from "./overlay";
import { PhonePreview } from "./PhonePreview";

/**
 * Content beside the live phone preview (desktop). An open sheet takes the preview's place; on phones
 * the sheet goes full screen and the preview is behind the top bar's Preview button.
 */
export function PreviewLayout({ handle, version, panel, children }: { handle: string; version: number; panel?: ReactNode; children: ReactNode }) {
  // Phones never load the side preview (two copies of the page, reloaded after every save); Preview opens it full screen.
  const desktop = useIsDesktop();
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px] xl:grid-cols-[minmax(0,760px)_360px] xl:justify-between">
      <div className="flex min-w-0 flex-col gap-5">{children}</div>
      <aside className="lg:sticky lg:top-[5.5rem] lg:self-start">
        {panel ??
          (desktop && (
            <div>
              <PhonePreview handle={handle} version={version} />
              <p className="mt-3 text-center text-xs text-neutral-500">Live preview</p>
            </div>
          ))}
      </aside>
    </div>
  );
}
