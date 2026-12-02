/** @jsxImportSource hono/jsx */
import type { Icon } from "../../shared/platforms";

export function SvgIcon({ icon, class: className }: { icon: Icon; class?: string }) {
  return icon.stroke ? (
    <svg class={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={icon.d} />
    </svg>
  ) : (
    <svg class={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d={icon.d} />
    </svg>
  );
}
