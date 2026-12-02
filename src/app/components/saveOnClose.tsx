import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef } from "react";

/**
 * Closing a sheet saves what's still unsaved in it. Each field or section with its own Save registers
 * here while it has edits; closing runs those saves in order and stays open if one fails.
 */
type Entry = { dirty: boolean; flush: () => Promise<boolean> };
export type FlushRegistry = {
  register: (entry: { current: Entry }) => () => void;
  hasDirty: () => boolean;
  flushAll: () => Promise<boolean>;
  /** Forgets every pending save (the block is being deleted). Fields register again when they mount. */
  discard: () => void;
};

export function useFlushRegistry(): FlushRegistry {
  const entries = useRef(new Set<{ current: Entry }>());
  return useMemo(
    () => ({
      register: (entry) => {
        entries.current.add(entry);
        return () => void entries.current.delete(entry);
      },
      hasDirty: () => [...entries.current].some((e) => e.current.dirty),
      flushAll: async () => {
        for (const e of [...entries.current]) {
          if (e.current.dirty && !(await e.current.flush())) return false;
        }
        return true;
      },
      discard: () => entries.current.clear(),
    }),
    [],
  );
}

const Ctx = createContext<FlushRegistry | null>(null);

export function SaveOnClose({ registry, children }: { registry: FlushRegistry; children: ReactNode }) {
  return <Ctx.Provider value={registry}>{children}</Ctx.Provider>;
}

/** Registers a pending save. Outside a sheet it does nothing, so the same component works anywhere. */
export function useFlushOnClose(dirty: boolean, flush: () => Promise<boolean>) {
  const registry = useContext(Ctx);
  const entry = useRef<Entry>({ dirty, flush });
  entry.current = { dirty, flush };
  useEffect(() => registry?.register(entry), [registry]);
}
