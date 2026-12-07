import { describe, expect, it } from "vitest";
import { type Access, canManageStore, closeAction, editorPath, parentPath, parseEditorPath, sectionsFor, settingsRowShown } from "../../src/app/nav";

const owner: Access = { storeEnabled: true, role: "owner" };
const admin: Access = { storeEnabled: true, role: "admin" };
const editor: Access = { storeEnabled: true, role: "editor" };
const storeOff: Access = { storeEnabled: false, role: "owner" };

describe("editor routes", () => {
  it.each([
    ["/edit", { section: "page", sheet: null, row: null }],
    ["/edit/", { section: "page", sheet: null, row: null }],
    ["/edit/add", { section: "page", sheet: { kind: "add" }, row: null }],
    ["/edit/header", { section: "page", sheet: { kind: "header" }, row: null }],
    ["/edit/block/b_12ab", { section: "page", sheet: { kind: "block", id: "b_12ab" }, row: null }],
    ["/edit/block/", { section: "page", sheet: null, row: null }],
    ["/edit/design", { section: "design", sheet: null, row: null }],
    ["/edit/audience", { section: "audience", sheet: null, row: null }],
    ["/stats", { section: "stats", sheet: null, row: null }],
    ["/edit/settings", { section: "settings", sheet: null, row: null }],
    ["/edit/settings/ai", { section: "settings", sheet: null, row: "ai" }],
    ["/connect", { section: "settings", sheet: null, row: "ai" }],
    ["/edit/settings/nope", { section: "settings", sheet: null, row: null }],
    ["/edit/earn", { section: "page", sheet: null, row: null }],
    ["/edit/whatever", { section: "page", sheet: null, row: null }],
  ])("%s", (path, route) => expect(parseEditorPath(path)).toEqual(route));

  it("round-trips canonical paths", () => {
    for (const p of ["/edit", "/edit/add", "/edit/header", "/edit/block/x1", "/edit/design", "/edit/audience", "/stats", "/edit/settings", "/edit/settings/import", "/edit/settings/redirect", "/edit/settings/utm", "/edit/settings/usage"]) {
      expect(editorPath(parseEditorPath(p))).toBe(p);
    }
    for (const p of ["/edit/sales", "/edit/settings/selling"]) expect(editorPath(parseEditorPath(p, owner))).toBe(p);
  });

  it("closes to the parent", () => {
    expect(parentPath(parseEditorPath("/edit/block/x1"))).toBe("/edit");
    expect(parentPath(parseEditorPath("/edit/add"))).toBe("/edit");
    expect(parentPath(parseEditorPath("/edit/settings/ai"))).toBe("/edit/settings");
    expect(parentPath(parseEditorPath("/connect"))).toBe("/edit/settings");
    expect(parentPath(parseEditorPath("/edit/design"))).toBe("/edit/design");
    expect(parentPath(parseEditorPath("/edit/settings/selling", admin))).toBe("/edit/settings");
  });

  it("goes back only over entries the editor pushed", () => {
    expect(closeAction({ stompOverlay: true })).toBe("back");
    expect(closeAction(null)).toBe("replace");
    expect(closeAction(undefined)).toBe("replace");
    expect(closeAction({ other: 1 })).toBe("replace");
  });

  it("lists phone tabs in order, with Sales only for owners and admins while the store is on", () => {
    expect(sectionsFor(storeOff).filter((s) => s.phoneTab).map((s) => s.label)).toEqual(["Page", "Design", "Audience", "Stats"]);
    expect(sectionsFor(storeOff).map((s) => s.label)).toEqual(["Page", "Design", "Audience", "Stats", "Settings"]);
    expect(sectionsFor(editor).map((s) => s.id)).not.toContain("sales");
    for (const a of [owner, admin]) {
      expect(sectionsFor(a).filter((s) => s.phoneTab).map((s) => s.label)).toEqual(["Page", "Design", "Audience", "Stats", "Sales"]);
      expect(sectionsFor(a).find((s) => s.id === "sales")).toMatchObject({ label: "Sales", path: "/edit/sales" });
    }
    expect(sectionsFor(owner).map((s) => s.id)).not.toContain("earn");
  });
});

describe("store gating", () => {
  it("is for owners and admins, only while the store is on", () => {
    expect([owner, admin, editor, storeOff, { storeEnabled: false, role: "admin" } as Access].map(canManageStore)).toEqual([true, true, false, false, false]);
  });

  it("opens Sales for owners and admins, and falls back to the page otherwise", () => {
    expect(parseEditorPath("/edit/sales", owner)).toEqual({ section: "sales", sheet: null, row: null });
    expect(parseEditorPath("/edit/sales", admin)).toEqual({ section: "sales", sheet: null, row: null });
    for (const a of [editor, storeOff, undefined]) expect(parseEditorPath("/edit/sales", a)).toEqual({ section: "page", sheet: null, row: null });
  });

  it("keeps the old Earn address falling back to the page, whoever opens it", () => {
    for (const a of [owner, admin, editor, storeOff]) expect(parseEditorPath("/edit/earn", a)).toEqual({ section: "page", sheet: null, row: null });
  });

  it("opens Settings → Selling for owners and admins, and the settings list otherwise", () => {
    expect(parseEditorPath("/edit/settings/selling", owner)).toEqual({ section: "settings", sheet: null, row: "selling" });
    expect(parseEditorPath("/edit/settings/selling", admin)).toEqual({ section: "settings", sheet: null, row: "selling" });
    for (const a of [editor, storeOff, undefined]) expect(parseEditorPath("/edit/settings/selling", a)).toEqual({ section: "settings", sheet: null, row: null });
  });

  it("shows the Selling row only to owners and admins while the store is on", () => {
    expect(settingsRowShown("selling", owner)).toBe(true);
    expect(settingsRowShown("selling", admin)).toBe(true);
    expect(settingsRowShown("selling", editor)).toBe(false);
    expect(settingsRowShown("selling", storeOff)).toBe(false);
    expect(settingsRowShown("handle", editor)).toBe(true);
  });

  it("opens Settings → Webhooks for owners and admins, store or not, and the settings list for editors", () => {
    expect(parseEditorPath("/edit/settings/webhooks", { storeEnabled: false, role: "editor" }).row).toBeNull();
    expect(parseEditorPath("/edit/settings/webhooks", { storeEnabled: false, role: "admin" }).row).toBe("webhooks");
    expect(parseEditorPath("/edit/settings/webhooks", owner).row).toBe("webhooks");
    expect(settingsRowShown("webhooks", editor)).toBe(false);
  });
});

describe("Settings → Connected apps", () => {
  it("opens for every role: the apps are the person's own", () => {
    for (const a of [owner, admin, editor, storeOff]) expect(parseEditorPath("/edit/settings/apps", a).row).toBe("apps");
  });
});

describe("Settings → API keys", () => {
  it("opens for every role, since keys act as the person who makes them", () => {
    for (const a of [owner, admin, editor, storeOff]) {
      const route = parseEditorPath("/edit/settings/api", a);
      expect(route).toEqual({ section: "settings", sheet: null, row: "api" });
      expect(settingsRowShown("api", a)).toBe(true);
      expect(editorPath(route)).toBe("/edit/settings/api");
      expect(parentPath(route)).toBe("/edit/settings");
    }
  });
});

describe("Settings → Custom domain", () => {
  const withDomains = (a: Access): Access => ({ ...a, customDomains: true });
  it("is for owners and admins, where the site has custom domains on", () => {
    expect(settingsRowShown("domain", withDomains(owner))).toBe(true);
    expect(settingsRowShown("domain", withDomains(admin))).toBe(true);
    expect(settingsRowShown("domain", withDomains(editor))).toBe(false);
    expect(settingsRowShown("domain", owner)).toBe(false);
    expect(settingsRowShown("domain", { ...owner, customDomains: false })).toBe(false);
  });

  it("opens at /edit/settings/domain, and falls back to the list for those who can't see it", () => {
    const route = parseEditorPath("/edit/settings/domain", withDomains(owner));
    expect(route).toEqual({ section: "settings", sheet: null, row: "domain" });
    expect(editorPath(route)).toBe("/edit/settings/domain");
    expect(parseEditorPath("/edit/settings/domain", withDomains(editor)).row).toBeNull();
    expect(parseEditorPath("/edit/settings/domain", owner).row).toBeNull();
  });
});
