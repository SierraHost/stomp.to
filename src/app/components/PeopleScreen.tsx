import { useEffect, useState } from "react";
import { useHost } from "../config";
import { api, ApiError, type PageView } from "../api";
import { Confirm, useDrawerFlag } from "./overlay";
import { Button, Card, cx, inputClass, useToast } from "./ui";

type Role = "owner" | "admin" | "editor";
type People = Awaited<ReturnType<typeof api.people>>;
const ROLE: Record<Role, string> = { owner: "Owner", admin: "Admin", editor: "Editor" };
const ago = (ms: number) => {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 2) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 24 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};

/**
 * Who manages this page: the owner, admins (everything, including settings, subscribers and people)
 * and editors (content and look). Invites go by email. The owner can also hand the page over to a new
 * owner, and stays on as an admin. Below, who changed what lately.
 */
export function PeopleScreen({ page, selling }: { page: PageView; selling: boolean }) {
  const host = useHost();
  const [data, setData] = useState<People | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"editor" | "admin">("editor");
  const [newOwner, setNewOwner] = useState("");
  const [confirmOpen, setConfirmOpen] = useDrawerFlag("handover");
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const load = () =>
    api.people().then(setData, (e) => {
      toast(e instanceof ApiError ? e.message : "Couldn't load the people on this page.", "error");
      setData(null);
    });
  useEffect(() => void load(), [page.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const admin = data?.role === "owner" || data?.role === "admin";
  const owner = data?.role === "owner";
  const act = async (run: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await run();
      toast(done);
      await load();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "That didn't work.", "error");
    }
    setBusy(false);
  };

  return (
    <div className="grid grid-cols-1 gap-5">
      <Card title="People" description="Admins can change everything, including settings, subscribers and who's here. Editors change content and look. Only the owner can't be removed.">
        <ul className="grid grid-cols-1 gap-2">
          {data?.people.map((p) => (
            <li key={p.userId} className="flex flex-wrap items-center gap-3 rounded-2xl bg-neutral-50 px-4 py-3 ring-1 ring-black/5">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">
                  {p.email}
                  {p.userId === data.me && <span className="font-normal text-neutral-500"> (you)</span>}
                </div>
                <div className="text-xs text-neutral-500">{ROLE[p.role]}</div>
              </div>
              {p.role !== "owner" && admin && (
                <select
                  className={cx(inputClass, "h-9 w-auto py-0 sm:text-sm")}
                  value={p.role}
                  disabled={busy}
                  aria-label={`Role for ${p.email}`}
                  onChange={(e) => void act(() => api.setPersonRole(p.userId, e.target.value as "editor" | "admin"), "Role changed")}
                >
                  <option value="editor">Editor</option>
                  <option value="admin">Admin</option>
                </select>
              )}
              {p.role !== "owner" && (admin || p.userId === data.me) && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await api.removePerson(p.userId);
                      if (p.userId === data.me) location.assign("/edit");
                    }, p.userId === data.me ? "You left this page" : "Removed")
                  }
                >
                  {p.userId === data.me ? "Leave" : "Remove"}
                </Button>
              )}
            </li>
          ))}
          {data?.staff.map((st) => (
            <li key={st.email} className="flex flex-wrap items-center gap-3 rounded-2xl bg-neutral-50 px-4 py-3 ring-1 ring-black/5">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{st.email}</div>
                <div className="text-xs text-neutral-500">Agency staff, through {st.via} · {st.via} decides who's on its staff</div>
              </div>
            </li>
          ))}
          {data?.invites.map((i) => (
            <li key={i.id} className="flex flex-wrap items-center gap-3 rounded-2xl px-4 py-3 ring-1 ring-dashed ring-black/15">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{i.email}</div>
                <div className="text-xs text-neutral-500">Invited as {ROLE[i.role].toLowerCase()} · not accepted yet</div>
              </div>
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void act(() => api.cancelInvite(i.id), "Invite canceled")}>
                Cancel
              </Button>
            </li>
          ))}
          {data?.handover && (
            <li className="flex flex-wrap items-center gap-3 rounded-2xl px-4 py-3 ring-1 ring-dashed ring-black/15">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{data.handover.email}</div>
                <div className="text-xs text-neutral-500">Offered the page as its new owner · not accepted yet</div>
              </div>
              {owner && (
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void act(api.cancelHandover, "Handover canceled")}>
                  Cancel
                </Button>
              )}
            </li>
          )}
        </ul>
        {admin && (
          <form
            className="mt-4 grid gap-2 sm:flex"
            onSubmit={(e) => {
              e.preventDefault();
              void act(async () => {
                await api.invitePerson(email.trim(), role);
                setEmail("");
              }, "Invite sent");
            }}
          >
            <input className={cx(inputClass, "sm:flex-1")} type="email" required value={email} placeholder="Their email address" aria-label="Email address to invite" onChange={(e) => setEmail(e.target.value)} />
            <select className={cx(inputClass, "sm:w-32")} value={role} aria-label="Role" onChange={(e) => setRole(e.target.value as "editor" | "admin")}>
              <option value="editor">Editor</option>
              <option value="admin">Admin</option>
            </select>
            <Button type="submit" disabled={busy}>
              Invite
            </Button>
          </form>
        )}
      </Card>
      {owner && (
        <Card
          title="Hand this page over"
          description={`Make someone else its owner, like a client you built it for or the person taking over from you. They accept from an email we send them. You stay on as an admin, and can leave any time.${selling ? " Finish or cancel any Pro checkout first." : ""}`}
        >
          <form
            className="grid gap-2 sm:flex"
            onSubmit={(e) => {
              e.preventDefault();
              setConfirmOpen(true);
            }}
          >
            <input
              className={cx(inputClass, "sm:flex-1")}
              type="email"
              required
              value={newOwner}
              placeholder="The new owner's email address"
              aria-label="The new owner's email address"
              onChange={(e) => setNewOwner(e.target.value)}
            />
            <Button type="submit" variant="secondary" disabled={busy}>
              Offer the page
            </Button>
          </form>
          {data.handover && (
            <p className="mt-2 text-xs text-neutral-500">
              A new offer replaces the one waiting for <span className="break-all">{data.handover.email}</span>.
            </p>
          )}
        </Card>
      )}
      <Confirm
        name="handover"
        open={confirmOpen}
        setOpen={setConfirmOpen}
        title="Hand this page over?"
        action="Send the offer"
        onConfirm={() =>
          void act(async () => {
            await api.offerHandover(newOwner.trim());
            setNewOwner("");
          }, "Offer sent")
        }
      >
        <span className="break-all font-semibold text-neutral-950">{newOwner.trim()}</span> will own{" "}
        <span className="break-all">
          {host}/{page.handle}
        </span>{" "}
        once they accept. They can then
        change everything and decide who helps with it, you included. You stay on as an admin. Until they accept, you can cancel the offer.
      </Confirm>
      {data && data.activity.length > 0 && (
        <Card title="Recent changes">
          <ul className="grid grid-cols-1 gap-1.5 text-sm">
            {data.activity.map((a, i) => (
              <li key={i} className="flex justify-between gap-3">
                <span className="min-w-0 truncate">
                  <b>{a.email}</b> {a.action}
                </span>
                <span className="shrink-0 text-neutral-500">{ago(a.at)}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
