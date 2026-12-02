import { useEffect, useRef, useState } from "react";
import { type CardStarterRequest, cardStarterSchema } from "../../shared/cardStarter";
import { phoneLabel } from "../../shared/contact";
import { DIAL_CODES } from "../../shared/phone";
import { LIMITS } from "../../shared/schema";
import { api, ApiError, type PageView } from "../api";
import { fitImage, PHOTO_ACCEPT, photoForUpload, squareImage } from "../image";
import { Drawer } from "./overlay";
import { Button, Card, inputClass, UiIcon } from "./ui";

/** On an empty page: offers to make the page a digital business card from one short form. */
export function CardStarterCard({ onStart }: { onStart: () => void }) {
  return (
    <Card
      className="bg-[linear-gradient(135deg,#eef6ff,#ffffff_60%)]"
      title="A digital business card?"
      description="Your name, job title and how to reach you, as a card on your page. People save it to their phone in one tap, and can send you theirs."
    >
      <Button onClick={onStart}>
        <UiIcon name="contact" className="size-4" /> Make a business card
      </Button>
    </Card>
  );
}

type Fields = { name: string; jobTitle: string; company: string; phone: string; email: string; website: string };

/** What the form starts with: the page's contact card when it has one (the starter updates it), else the page's name. */
function startingFields(page: PageView): { fields: Fields; dial: string } {
  const card = page.blocks.find((b) => b.type === "contact");
  if (card?.type === "contact") {
    const c = card.card;
    const dial = c.phone && !c.phone.startsWith("+1") ? (DIAL_CODES.find(([, code]) => c.phone!.startsWith(code))?.[1] ?? "+1") : "+1";
    return { fields: { name: c.name, jobTitle: c.jobTitle, company: c.company, phone: c.phone ? phoneLabel(c.phone) : "", email: c.email ?? "", website: c.website ?? "" }, dial };
  }
  const name = page.displayName && page.displayName !== page.handle ? page.displayName : "";
  return { fields: { name, jobTitle: "", company: "", phone: "", email: "", website: "" }, dial: "+1" };
}

const noop = () => {};

/** What the form sends: only filled fields. Null until it has a name and a way to reach you. */
function requestOf(f: Fields, dial: string): CardStarterRequest | null {
  const t = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim()])) as Fields;
  if (!t.name || !(t.phone || t.email || t.website)) return null;
  const given = Object.fromEntries(Object.entries(t).filter(([, v]) => v)) as Partial<Fields>;
  return { ...given, name: t.name, ...(t.phone && { dialCode: dial }) };
}

/** "Make a business card": the form, then what it did. In a drawer from the empty page, and in Add. */
export function CardStarterPanel({ page, apply, onDone }: { page: PageView; apply: (page: PageView) => void; onDone: () => void }) {
  const start = startingFields(page);
  const [fields, setFields] = useState<Fields>(start.fields);
  const [dial, setDial] = useState(start.dial);
  const [photo, setPhoto] = useState<File | null>(null);
  const [logo, setLogo] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ added: string[]; problems: string[] } | null>(null);
  const running = useRef(false);
  const request = requestOf(fields, dial);
  const hasCard = page.blocks.some((b) => b.type === "contact");

  async function build() {
    if (!request || running.current) return;
    // The same checks the server runs first, so a number it can't use is named at once, without a trip to it.
    const checked = cardStarterSchema.safeParse(request);
    if (!checked.success) {
      setError(checked.error.issues[0]?.message ?? "Check the form.");
      return;
    }
    running.current = true;
    setBusy(true);
    setError(null);
    const problems: string[] = [];
    // The photo and logo are scaled down while the card is made, one at a time (a phone holds one big photo in memory
    // at once). That's work in the browser only, so it can't get in the way of anything on the server.
    let queue: Promise<unknown> = Promise.resolve();
    const inTurn = <T,>(work: () => Promise<T>): Promise<T> => {
      const done = queue.then(work);
      queue = done.catch(noop);
      return done;
    };
    const avatarBlob = photo && !page.avatarUrl ? inTurn(() => photoForUpload(photo, (p) => squareImage(p))) : null;
    const cardBlob = photo ? inTurn(() => squareImage(photo, 256)) : null;
    const logoBlob = logo ? inTurn(() => photoForUpload(logo, (p) => fitImage(p, 400, "transparent"))) : null;
    // If the card isn't made, these are never awaited; a photo that couldn't be scaled then fails quietly. Awaiting
    // one below still gets its error.
    for (const blob of [avatarBlob, cardBlob, logoBlob]) blob?.catch(noop);
    try {
      const r = await api.startCard(request);
      apply(r.page);
      const card = r.page.blocks.find((b) => b.type === "contact");
      const cardId = card?.id;
      const needsAvatar = !r.page.avatarUrl;
      let photoProblem: string | null = null;
      let logoProblem: string | null = null;
      const failed = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : "it didn't upload.");
      // The photo and logo go on once the card exists, through the card's own image routes.
      const putPhoto = async () => {
        if (!cardId || !photo) return;
        try {
          // A page without a profile photo takes this one first (a new profile photo takes the card's copy off).
          if (needsAvatar) apply(await api.uploadAvatar(await (avatarBlob ?? photoForUpload(photo, (p) => squareImage(p)))));
          apply(await api.uploadBlockImage(cardId, await cardBlob!));
        } catch (e) {
          photoProblem = `Photo: ${failed(e)} Add it from the card's settings.`;
        }
      };
      const putLogo = async () => {
        if (!cardId || !logo) return;
        try {
          apply(await api.uploadContactLogo(cardId, await logoBlob!));
        } catch (e) {
          logoProblem = `Logo: ${failed(e)} Add it from the card's settings.`;
        }
      };
      // The photo and the logo upload side by side: two changes to the card at once both land (the server tries each
      // twice). A new profile photo also changes the card when it already has a photo (it takes it off), so then the
      // logo waits, as before, and never more than two uploads change the card at once.
      const together = !!(cardId && photo && logo) && !(needsAvatar && card?.type === "contact" && card.photoUrl);
      if (together) {
        await Promise.all([putPhoto(), putLogo()]);
        // Either answer can arrive last, so the page is read once more to show both.
        await api.page().then(apply, noop);
      } else {
        await putPhoto();
        await putLogo();
      }
      for (const problem of [photoProblem, logoProblem]) if (problem) problems.push(problem);
      setDone({ added: r.added, problems });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't make the card. Check your connection.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  if (done) return <Summary {...done} onDone={onDone} />;

  const set = (patch: Partial<Fields>) => setFields((f) => ({ ...f, ...patch }));
  const input = (key: keyof Fields, label: string, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className="grid gap-1 text-xs font-semibold text-neutral-600">
      {label}
      <input className={inputClass} value={fields[key]} onChange={(e) => set({ [key]: e.target.value })} maxLength={LIMITS.title} {...extra} />
    </label>
  );

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void build();
      }}
      className="flex flex-col gap-5"
    >
      <p className="text-sm text-neutral-500">
        {hasCard
          ? "Your contact card becomes a full card at the top of your page, and people who save it can send theirs back. The rest of your page stays as it is."
          : "Your card goes at the top of your page, and people who save it can send theirs back. Anyone who opens your page can see these details."}
      </p>
      <section className="grid gap-3">
        {input("name", "Name", { required: true, autoComplete: "name", placeholder: "Ana Ruiz" })}
        {input("jobTitle", "Job title (optional)", { autoComplete: "organization-title", placeholder: "Sales Director" })}
        {input("company", "Company (optional)", { autoComplete: "organization", placeholder: "Acme Co" })}
      </section>
      <section className="grid gap-3">
        <h3 className="text-xs font-bold uppercase tracking-wider text-neutral-500">How to reach you (at least one)</h3>
        <div className="grid grid-cols-[6.5rem_1fr] items-end gap-2">
          <label className="grid gap-1 text-xs font-semibold text-neutral-600">
            Country
            <select className={inputClass} value={dial} onChange={(e) => setDial(e.target.value)} aria-label="Country code">
              {DIAL_CODES.map(([cc, code]) => (
                <option key={cc} value={code}>
                  {cc} {code}
                </option>
              ))}
            </select>
          </label>
          {input("phone", "Phone", { type: "tel", inputMode: "tel", autoComplete: "tel-national", maxLength: 40, placeholder: "(407) 555-0100" })}
        </div>
        {input("email", "Email", { type: "email", autoComplete: "email", autoCapitalize: "none", maxLength: 254, placeholder: "you@company.com" })}
        {input("website", "Website", { inputMode: "url", autoCapitalize: "none", spellCheck: false, maxLength: 2048, placeholder: "company.com (leave blank to use this page)" })}
      </section>
      <section className="grid gap-3">
        <h3 className="text-xs font-bold uppercase tracking-wider text-neutral-500">Photo and logo (optional)</h3>
        <FilePick label="Your photo" hint={page.avatarUrl ? "Shown on the card and saved with your contact." : "Shown on the card, saved with your contact, and used as your profile photo."} file={photo} onPick={setPhoto} />
        <FilePick label="Company logo" hint="Shown on the card, beside your name. A PNG with a transparent background looks best." file={logo} onPick={setLogo} />
      </section>
      {error && (
        <p role="alert" className="rounded-xl bg-red-50 px-3.5 py-2.5 text-sm font-semibold text-red-700">
          {error}
        </p>
      )}
      <Button type="submit" size="lg" disabled={busy || !request}>
        {busy ? "Making your card…" : hasCard ? "Make it a business card" : "Make my business card"}
      </Button>
    </form>
  );
}

function FilePick({ label, hint, file, onPick }: { label: string; hint: string; file: File | null; onPick: (f: File | null) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  useEffect(() => {
    if (!file) return setPreview(null);
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return (
    <div className="flex items-center gap-3">
      <button type="button" onClick={() => ref.current?.click()} aria-label={`Choose ${label.toLowerCase()}`} className="grid size-14 shrink-0 place-items-center overflow-hidden rounded-xl bg-neutral-100 text-lg font-semibold text-neutral-400 ring-1 ring-black/10">
        {preview ? <img src={preview} alt="" className="size-full object-contain" /> : "+"}
      </button>
      <div className="min-w-0 text-sm">
        <div className="font-semibold">{label}</div>
        <div className="text-neutral-500">{hint}</div>
        {file && (
          <button type="button" className="mt-1 h-8 rounded-full px-3 text-sm font-semibold text-red-600 hover:bg-red-50" onClick={() => onPick(null)}>
            Remove
          </button>
        )}
      </div>
      <input
        ref={ref}
        type="file"
        accept={PHOTO_ACCEPT}
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) onPick(f);
        }}
      />
    </div>
  );
}

function Summary({ added, problems, onDone }: { added: string[]; problems: string[]; onDone: () => void }) {
  // The form was just replaced by this summary: move focus here, so screen readers read it.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <div className="flex flex-col gap-4">
      <h3 ref={heading} tabIndex={-1} className="text-sm font-bold outline-none">
        Your business card is on your page
      </h3>
      <ul className="grid gap-1.5">
        {added.map((a) => (
          <li key={a} className="flex items-start gap-2 text-sm">
            <UiIcon name="check" className="mt-0.5 size-4 shrink-0 text-green-700" />
            {a}
          </li>
        ))}
      </ul>
      {problems.map((p) => (
        <p key={p} className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-950">
          {p}
        </p>
      ))}
      <p className="text-sm text-neutral-500">Change anything from the card's settings: tap Contact card on your page. Share it from Share, as a link or a QR code.</p>
      <Button size="lg" onClick={onDone}>
        Done
      </Button>
    </div>
  );
}

/** The business card starter in a drawer, from the empty page. */
export function CardStarterDrawer({ open, onClose, page, apply }: { open: boolean; onClose: () => void; page: PageView; apply: (page: PageView) => void }) {
  return (
    <Drawer label="Make a business card" open={open} onClose={onClose} desktop="modal" wide>
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-bold tracking-tight">Make a business card</h2>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
        {/* A fresh form each time it opens, filled from the page as it is then. */}
        {open && <CardStarterPanel page={page} apply={apply} onDone={onClose} />}
      </div>
    </Drawer>
  );
}
