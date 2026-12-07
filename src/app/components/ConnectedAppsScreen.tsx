import { useEffect, useState } from "react";
import { api, ApiError, type ConnectedApps } from "../api";
import type { ConnectedApp } from "../../worker/services/connectedApps";
import { Button, Card, UiIcon, useToast } from "./ui";

const message = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);
const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
const webhooks = (n: number) => `${n} webhook${n === 1 ? "" : "s"}`;

/**
 * Settings → Connected apps: the apps this person let in (AI apps, and apps like Zapier on the REST API), each with
 * Disconnect, which stops it at once and removes the webhooks it added for them.
 */
export function ConnectedAppsScreen() {
  const toast = useToast();
  const [state, setState] = useState<ConnectedApps | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    api.connectedApps().then(setState, () => setFailed(true));
  }, []);

  async function disconnect(app: ConnectedApp) {
    const also = app.webhooks ? ` The ${webhooks(app.webhooks)} it added for you will be removed too.` : "";
    if (!confirm(`Disconnect "${app.name}"? It stops working at once, in your AI app and through the API.${also}`)) return;
    try {
      const { removedWebhooks } = await api.disconnectApp(app.clientId);
      setState((s) => (s ? { ...s, apps: s.apps.filter((a) => a.clientId !== app.clientId) } : s));
      toast(removedWebhooks ? `Disconnected, and ${webhooks(removedWebhooks)} removed` : "Disconnected");
    } catch (err) {
      toast(message(err, "We couldn't disconnect that app. Try again."), "error");
    }
  }

  return (
    <Card title="Connected apps" description="Apps you let in with your stomp.to sign-in: AI apps like Claude and ChatGPT, and apps that use the API. They act as you.">
      {failed ? (
        <p className="text-sm text-neutral-500">Your apps didn't load. Refresh to try again.</p>
      ) : !state ? (
        <p className="text-sm text-neutral-500">Loading…</p>
      ) : (
        <div className="grid gap-4">
          {state.apps.length ? (
            <ul className="divide-y divide-black/5 rounded-2xl ring-1 ring-black/5">
              {state.apps.map((a) => (
                <li key={a.clientId} className="flex items-start gap-3 py-3 pl-4 pr-2">
                  <UiIcon name="plug" className="mt-0.5 size-5 shrink-0 text-neutral-500" />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-[15px] font-semibold">{a.name}</span>
                    <span className="block text-xs text-neutral-500">
                      Connected {day(a.connectedAt)}
                      {a.webhooks ? ` · Added ${webhooks(a.webhooks)}` : ""}
                    </span>
                  </span>
                  <Button variant="danger" size="sm" className="h-10 shrink-0" onClick={() => void disconnect(a)} aria-label={`Disconnect ${a.name}`}>
                    Disconnect
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-neutral-500">No apps are connected.</p>
          )}
          <p className="text-sm text-neutral-600">{state.can}</p>
        </div>
      )}
    </Card>
  );
}
