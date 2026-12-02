import { scheduleState } from "../../shared/blocks";
import { platformById } from "../../shared/platforms";
import { api, type Mutate, type PageView } from "../api";
import { type Block, BlockIcon, blockDetail, blockName, scheduleLabel } from "./blockPanels";
import { SortableList } from "./Sortable";
import { cx, PlatformIcon, Toggle, UiIcon } from "./ui";

/** The page's blocks as compact rows. Tap a row for its sheet; drag the handle to reorder. */
export function BlockList({ page, mutate, reorder, onOpen, onAdd, selected }: { page: PageView; mutate: Mutate; reorder: (ids: string[]) => void; onOpen: (id: string) => void; onAdd: () => void; selected?: string }) {
  return (
    <div className="flex flex-col gap-2">
      {page.blocks.length > 0 && <SortableList items={page.blocks} onReorder={reorder} render={(b, handle) => <Row block={b} handle={handle} mutate={mutate} onOpen={onOpen} selected={b.id === selected} />} />}
      <button
        type="button"
        onClick={onAdd}
        className="flex min-h-14 items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-neutral-300 px-4 text-sm font-semibold text-neutral-500 hover:border-neutral-400 hover:text-neutral-800"
      >
        <UiIcon name="plus" className="size-4" />
        {page.blocks.length ? "Add a link, music, video, gallery, FAQ…" : "Add your first link"}
      </button>
    </div>
  );
}

function Row({ block, handle, mutate, onOpen, selected }: { block: Block; handle: React.ReactNode; mutate: Mutate; onOpen: (id: string) => void; selected: boolean }) {
  const schedule = scheduleLabel(block);
  const offSchedule = scheduleState(block) === "upcoming" || scheduleState(block) === "ended";
  const cardChip =
    block.type === "link" && block.imageUrl ? (block.layout === "card" ? "Big card" : block.layout === "swipe" ? "Swipeable card" : null) : block.type === "contact" && block.layout === "card" ? "Full card" : null;
  const name = blockName(block);
  return (
    <div className={cx("flex items-center gap-1 rounded-2xl bg-white pl-1 pr-2 ring-1 transition", selected ? "ring-2 ring-neutral-950" : block.spotlight ? "ring-2 ring-amber-400" : "ring-black/10 hover:ring-black/25")}>
      <div className="shrink-0">{handle}</div>
      <button type="button" onClick={() => onOpen(block.id)} className={cx("flex min-w-0 flex-1 items-center gap-3 py-2.5 text-left", (!block.visible || offSchedule) && "opacity-55")}>
        <span className={cx("grid size-10 shrink-0 place-items-center overflow-hidden rounded-xl bg-neutral-100 text-neutral-600", block.type === "header" && "bg-transparent")}>
          <BlockIcon block={block} />
        </span>
        <span className="min-w-0 flex-1">
          <span className={cx("block truncate text-[15px] font-semibold", block.type === "header" && "text-sm uppercase tracking-wide text-neutral-500")}>{name}</span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5">
            {block.spotlight && <Chip className="bg-amber-100 text-amber-800">Spotlight</Chip>}
            {cardChip && <Chip className="bg-lime/60 text-neutral-900">{cardChip}</Chip>}
            {schedule && <Chip className="bg-neutral-100 text-neutral-700">{offSchedule ? schedule : "Scheduled"}</Chip>}
            {block.type === "link" && block.locked && <Chip className="bg-violet-100 text-violet-800">Locked</Chip>}
            {!block.visible && <Chip className="bg-neutral-100 text-neutral-700">Hidden</Chip>}
            {block.type === "product" && block.takenDown && <Chip className="bg-red-100 text-red-800">Taken down</Chip>}
            {block.type === "product" && !block.ready && !block.takenDown && <Chip className="bg-amber-100 text-amber-900">Draft</Chip>}
            {block.type === "product" && block.ready && block.soldOut && <Chip className="bg-red-100 text-red-800">Sold out</Chip>}
            {block.type === "product" && block.ready && !block.soldOut && block.sold !== null && <Chip className={block.sold ? "bg-emerald-100 text-emerald-800" : "bg-neutral-100 text-neutral-600"}>{block.sold} sold</Chip>}
            <span className="truncate text-xs text-neutral-500">{blockDetail(block)}</span>
          </span>
        </span>
      </button>
      <Toggle checked={block.visible} label={block.visible ? `Hide ${name}` : `Show ${name}`} onChange={(visible) => void mutate(() => api.updateBlock(block.id, { visible }))} />
    </div>
  );
}

function Chip({ className, children }: { className: string; children: React.ReactNode }) {
  return <span className={cx("shrink-0 whitespace-nowrap rounded-full px-1.5 py-px text-[11px] font-semibold", className)}>{children}</span>;
}

/** The top of the page as visitors see it: photo, name, bio and social icons. Tap to edit. */
export function HeaderCard({ page, onOpen }: { page: PageView; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} aria-label="Edit your photo, name, bio and social icons" className="flex w-full items-center gap-4 rounded-3xl bg-white p-4 text-left ring-1 ring-black/5 transition hover:ring-black/20 sm:p-5">
      <span className="grid size-16 shrink-0 place-items-center overflow-hidden rounded-full bg-neutral-100 text-2xl font-bold text-neutral-400">
        {page.avatarUrl ? <img src={page.avatarUrl} alt="" className="size-full object-cover" /> : (page.displayName || page.handle).slice(0, 1).toUpperCase()}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-base font-bold">{page.displayName || page.handle}</span>
        <span className={cx("mt-0.5 line-clamp-2 text-sm", page.bio ? "text-neutral-600" : "text-neutral-400")}>{page.bio || "Add a short bio"}</span>
        <span className="mt-2 flex flex-wrap items-center gap-1.5">
          {page.socials.slice(0, 8).map((s) => {
            const p = platformById(s.platform);
            return (
              <span key={s.id} className="grid size-7 place-items-center rounded-full bg-neutral-100 text-neutral-700" title={p.name}>
                <PlatformIcon icon={p.icon} className="size-3.5" />
              </span>
            );
          })}
          {page.socials.length > 8 && <span className="text-xs font-semibold text-neutral-500">+{page.socials.length - 8}</span>}
          {page.socials.length === 0 && <span className="rounded-full border border-dashed border-neutral-300 px-2.5 py-1 text-xs font-semibold text-neutral-500">+ Social icons</span>}
        </span>
      </span>
      <span className="hidden shrink-0 rounded-full bg-neutral-100 px-3 py-1.5 text-sm font-semibold text-neutral-700 sm:block">Edit</span>
    </button>
  );
}
