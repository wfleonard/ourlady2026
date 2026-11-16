#!/usr/bin/env node
// Tells IndexNow (Bing, Yandex, Seznam, Naver) which pages changed, so they
// recrawl them without waiting. Google doesn't use IndexNow; request indexing
// there in Search Console.
//
// pm-update runs it with --all after each deploy that changes the site. By hand,
// once the changes are live:
//
//   node scripts/indexnow.mjs /about /shipping-and-returns   paths or full URLs
//   node scripts/indexnow.mjs --all                          every URL in the live sitemap
//   git diff --name-only ... | ... | node scripts/indexnow.mjs   one per line on stdin
//   add --dry-run to check the URLs without submitting
//
// Every URL is fetched first and the run stops if any doesn't return 200:
// IndexNow rejects the whole batch over one bad URL, and a page that 404s
// shouldn't be pushed to a crawler anyway.

import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = "https://primosmaternos.com";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// The key is the public/<key>.txt file whose content is its own name.
const publicDir = join(root, "app/public");
const key = readdirSync(publicDir)
  .filter((f) => /^[0-9a-f]{8,128}\.txt$/.test(f))
  .map((f) => f.slice(0, -4))
  .find((k) => readFileSync(join(publicDir, `${k}.txt`), "utf8").trim() === k);
if (!key) throw new Error("No IndexNow key file in app/public");

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
let inputs = args.filter((a) => !a.startsWith("--"));

if (args.includes("--all")) {
  const xml = await (await fetch(`${SITE}/sitemap.xml`)).text();
  inputs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
} else if (inputs.length === 0 && !process.stdin.isTTY) {
  inputs = readFileSync(0, "utf8").split(/\s+/).filter(Boolean);
}
if (inputs.length === 0) {
  console.error("Usage: node scripts/indexnow.mjs [--all] [--dry-run] [/path | URL ...]");
  process.exit(1);
}

const urls = [
  ...new Set(
    inputs.map((u) => {
      const url = u.startsWith("http") ? u : `${SITE}${u === "/" ? "" : u.startsWith("/") ? u : `/${u}`}`;
      if (!url.startsWith(SITE)) throw new Error(`Not on ${SITE}: ${u}`);
      return url;
    })
  ),
];

const keyUrl = `${SITE}/${key}.txt`;
const keyLive = await fetch(keyUrl).then(async (r) => r.ok && (await r.text()).trim() === key);
if (!keyLive) throw new Error(`Key file is not live at ${keyUrl}; deploy first`);

const bad = [];
for (const url of urls) {
  const res = await fetch(url, { method: "HEAD", redirect: "manual" });
  if (res.status !== 200) bad.push(`${res.status} ${url}`);
}
if (bad.length) {
  console.error(`Not submitted. These don't return 200:\n${bad.join("\n")}`);
  process.exit(1);
}

console.log(`${urls.length} URLs return 200:\n${urls.join("\n")}`);
if (dryRun) process.exit(0);

const res = await fetch("https://api.indexnow.org/indexnow", {
  method: "POST",
  headers: { "Content-Type": "application/json; charset=utf-8" },
  body: JSON.stringify({ host: new URL(SITE).host, key, keyLocation: keyUrl, urlList: urls }),
});
// 200 = accepted, 202 = accepted, key check still pending.
console.log(`IndexNow: HTTP ${res.status} ${await res.text()}`.trim());
if (res.status !== 200 && res.status !== 202) process.exit(1);
