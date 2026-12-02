#!/usr/bin/env node
/**
 * Refreshes src/worker/data/disposable-domains.txt, the list of throwaway email domains that can't sign in to stomp.to
 * (src/worker/services/throwaway.ts). The list is github.com/disposable/disposable-email-domains, MIT licensed
 * (src/worker/data/disposable-domains.LICENSE): its domains_mx.txt, the throwaway domains that still receive mail.
 *
 *   node scripts/update-disposable-domains.mjs
 *
 * .github/workflows/refresh-domains.yml runs it every month and opens a pull request; run it by hand any time, then run
 * the tests: they check that no big real provider made it onto the list. `CHECK_FRESHNESS=1 pnpm test` also fails once
 * the list is six months old.
 *
 * Listed public suffixes (pp.ua, ddns.net and the like, from publicsuffix.org) are written as "=domain": anyone can
 * register under them, so they match only themselves, never the domains under them.
 */
import { writeFile } from "node:fs/promises";

const SOURCE = "https://raw.githubusercontent.com/disposable/disposable-email-domains/master/domains_mx.txt";
const SUFFIXES = "https://publicsuffix.org/list/public_suffix_list.dat";
const OUT = new URL("../src/worker/data/disposable-domains.txt", import.meta.url);

const res = await fetch(SOURCE);
if (!res.ok) throw new Error(`Couldn't fetch the list: ${res.status} ${SOURCE}`);
const domains = [
  ...new Set(
    (await res.text())
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(line)),
  ),
].sort();
if (domains.length < 10_000) throw new Error(`Only ${domains.length} domains came back; keeping the old list.`);

const psl = await fetch(SUFFIXES);
if (!psl.ok) throw new Error(`Couldn't fetch the public suffix list: ${psl.status} ${SUFFIXES}`);
const rules = new Set(
  (await psl.text())
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line && !line.startsWith("//")),
);
if (rules.size < 5_000) throw new Error(`Only ${rules.size} public suffix rules came back; keeping the old list.`);
/** A public suffix: a rule itself, or under a "*." rule without a "!" exception. */
const isSuffix = (d) => rules.has(d) || (rules.has(`*.${d.slice(d.indexOf(".") + 1)}`) && !rules.has(`!${d}`));
const lines = domains.map((d) => (isSuffix(d) ? `=${d}` : d));

const today = new Date().toISOString().slice(0, 10);
const header = [
  "# Throwaway email domains stomp.to refuses for sign-in and invites (src/worker/services/throwaway.ts).",
  `# From ${SOURCE}`,
  "# MIT license: see disposable-domains.LICENSE. Refresh with: node scripts/update-disposable-domains.mjs",
  "# A line starting with = is a public suffix: it matches only itself, not the domains under it.",
  `# Fetched ${today}`,
];
await writeFile(OUT, `${header.join("\n")}\n${lines.join("\n")}\n`);
console.log(`Wrote ${domains.length} domains, ${lines.filter((l) => l.startsWith("=")).length} of them public suffixes (fetched ${today}).`);
