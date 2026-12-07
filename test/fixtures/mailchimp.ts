import { setConnectionFetcher } from "../../src/worker/services/connections";

/**
 * A fake Mailchimp Marketing API (3.0) for connection tests: one audience's members, kept by lowercase email. It plays
 * the calls stomp.to makes, through setConnectionFetcher, and records each one. Batches run when polled, in shuffled
 * order, as Mailchimp doesn't promise any order within a batch.
 */
export type FakeMember = { status: "subscribed" | "unsubscribed" | "cleaned" | "pending" | "transactional"; tags: string[]; merge: Record<string, string> };
export type FakeCall = { url: string; method: string; body: string };
type Op = { method: string; path: string; operation_id?: string; body?: string };

async function md5(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("MD5", new TextEncoder().encode(text)));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function shuffled<T>(list: T[]): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export function fakeMailchimp(opts: { mergeTags?: string[]; batchPolls?: number; refuseKey?: boolean } = {}) {
  const members = new Map<string, FakeMember>();
  const calls: FakeCall[] = [];
  const batches = new Map<string, { ops: Op[]; polls: number; result: { total_operations: number; finished_operations: number; errored_operations: number } | null }>();
  const mergeTags = opts.mergeTags ?? ["FNAME", "LNAME"];
  let nextBatch = 1;

  const byHash = async (hash: string) => {
    for (const email of members.keys()) if ((await md5(email)) === hash) return email;
    return null;
  };

  /** One call to the API, by method, path (after /3.0) and body. Batches run their operations through it too. */
  async function handle(method: string, path: string, body: string): Promise<Response> {
    const url = new URL(path, "https://fake.invalid");
    const parts = url.pathname.split("/").filter(Boolean);
    const data = body ? (JSON.parse(body) as Record<string, unknown>) : {};
    if (parts[0] === "lists" && parts.length === 2 && method === "GET") return Response.json({ name: "Fans" });
    if (parts[0] === "lists" && parts[2] === "merge-fields" && method === "GET") return Response.json({ merge_fields: mergeTags.map((tag) => ({ tag })) });
    if (parts[0] === "lists" && parts[2] === "members" && parts.length === 3 && method === "POST") {
      const email = String(data.email_address ?? "").toLowerCase();
      if (!email.includes("@")) return Response.json({ title: "Invalid Resource", detail: "Please provide a valid email address." }, { status: 400 });
      if (members.has(email)) return Response.json({ title: "Member Exists", detail: `${email} is already a list member.` }, { status: 400 });
      members.set(email, { status: data.status as FakeMember["status"], tags: [...((data.tags as string[] | undefined) ?? [])], merge: { ...((data.merge_fields as Record<string, string> | undefined) ?? {}) } });
      return Response.json({ id: await md5(email), email_address: email, status: data.status });
    }
    if (parts[0] === "lists" && parts[2] === "members" && parts.length >= 4) {
      const email = await byHash(parts[3]!);
      const member = email ? members.get(email) : undefined;
      if (!member) return Response.json({ title: "Resource Not Found" }, { status: 404 });
      if (parts[4] === "tags" && method === "POST") {
        for (const t of (data.tags as { name: string; status: string }[]) ?? []) {
          if (t.status === "active" && !member.tags.includes(t.name)) member.tags.push(t.name);
          if (t.status === "inactive") member.tags = member.tags.filter((x) => x !== t.name);
        }
        return new Response(null, { status: 204 });
      }
      if (parts.length === 4 && method === "GET") return Response.json({ status: member.status, tags: member.tags.map((name, i) => ({ id: i + 1, name })) });
      if (parts.length === 4 && method === "PATCH") {
        if (data.status) member.status = data.status as FakeMember["status"];
        if (data.merge_fields) member.merge = { ...member.merge, ...(data.merge_fields as Record<string, string>) };
        return Response.json({ status: member.status });
      }
    }
    if (parts[0] === "batches" && parts.length === 1 && method === "POST") {
      const id = `batch${nextBatch++}`;
      const ops = (data.operations as Op[]) ?? [];
      batches.set(id, { ops, polls: 0, result: null });
      return Response.json({ id, status: "pending", total_operations: ops.length });
    }
    if (parts[0] === "batches" && parts.length === 2 && method === "GET") {
      const batch = batches.get(parts[1]!);
      if (!batch) return Response.json({ title: "Resource Not Found" }, { status: 404 });
      batch.polls++;
      if (!batch.result && batch.polls >= (opts.batchPolls ?? 1)) {
        let errored = 0;
        for (const op of shuffled(batch.ops)) if (!(await handle(op.method, op.path, op.body ?? "")).ok) errored++;
        batch.result = { total_operations: batch.ops.length, finished_operations: batch.ops.length, errored_operations: errored };
      }
      return Response.json({ id: parts[1], status: batch.result ? "finished" : "started", ...(batch.result ?? { total_operations: batch.ops.length, finished_operations: 0, errored_operations: 0 }) });
    }
    return Response.json({ title: "Resource Not Found" }, { status: 404 });
  }

  setConnectionFetcher(async (url, init) => {
    const body = typeof init?.body === "string" ? init.body : "";
    const method = init?.method ?? "GET";
    calls.push({ url, method, body });
    const match = /^https:\/\/[a-z]+\d+\.api\.mailchimp\.com\/3\.0(\/.*)$/.exec(url);
    if (!match) return new Response("no network in tests", { status: 503 });
    if (opts.refuseKey) return Response.json({ title: "API Key Invalid" }, { status: 401 });
    return handle(method, match[1]!, body);
  });

  return { members, calls };
}
