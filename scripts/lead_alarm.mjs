// Lead alarm that runs in GitHub's cloud, so it does not depend on anyone's laptop being awake.
//
// Why: the hourly Claude task only runs while the founder's Mac is on — it missed 2026-09-27 → 2026-10-01 entirely —
// and the server-side notify-inquiry function cannot send until RESEND_API_KEY is set. This job asks the database one
// question every hour, "how many quote requests are waiting?", and turns a new answer into a GitHub issue that
// @mentions the owner plus a failed run. GitHub emails the owner about both.
//
// It reads ONE number (public.pending_lead_count(), granted to the public anon role) and writes nothing but that
// number to GitHub. This repo is public: no name, address or message may ever appear in an issue or a log line.
// Accept only a Supabase publishable key (or the old, project-matched anon JWT). No privileged key, raw
// response, or request detail belongs in this public workflow. An explicitly provided public key can skip discovery.
import { execFileSync } from "node:child_process";

const SITE = "https://wine.equipment";
const SUPABASE = "https://nmnvdlaqedbldbdztjih.supabase.co";
const OWNER = "AlonDrilich";
const LABEL = "lead-alarm";
const SIMULATE = Math.max(0, Number(process.env.SIMULATE || 0) | 0); // manual runs only: tests the alert path

const gh = (...args) => execFileSync("gh", args, { encoding: "utf8" }).trim();
const openIssues = () => JSON.parse(gh("issue", "list", "--label", LABEL, "--state", "open", "--json", "number,title"));

const PROJECT_REF = new URL(SUPABASE).hostname.split(".")[0];

function publicKeyType(key) {
  if (/^sb_publishable_[A-Za-z0-9_-]{12,}$/.test(key)) return "publishable";
  if (!/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(key)) return null;
  try {
    const claims = JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString("utf8"));
    return claims.role === "anon" && claims.ref === PROJECT_REF ? "anon" : null;
  } catch {
    return null;
  }
}

async function read(url) {
  // Keep discovery on the first-party site and avoid leaking config in fetch errors.
  try {
    const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(12000) });
    if (r.ok) return await r.text();
  } catch { /* a failed fetch is handled as unavailable */ }
  return "";
}

async function publicKey() {
  if (process.env.SUPABASE_PUBLISHABLE_KEY) {
    const key = process.env.SUPABASE_PUBLISHABLE_KEY.trim();
    if (!publicKeyType(key)) throw new Error("configured key is not a publishable key for the alarm");
    return key;
  }
  const html = await read(SITE + "/");
  const paths = [...new Set([...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)]
    .map((match) => {
      try {
        const url = new URL(match[1], SITE);
        return url.origin === SITE && /^\/assets\/[\w.-]+\.js$/.test(url.pathname) ? url.pathname : null;
      } catch { return null; }
    }).filter(Boolean))];
  for (const path of paths.slice(0, 8)) {
    const js = await read(SITE + path);
    if (!js.includes(SUPABASE)) continue;
    const candidates = [...new Set(js.match(/sb_publishable_[A-Za-z0-9_-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+/g) || [])]
      .filter((key) => publicKeyType(key));
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) throw new Error("the site's database key is ambiguous; configure the alarm's public key");
  }
  throw new Error("the site's public database key could not be found");
}

async function pendingCount() {
  const key = await publicKey();
  const headers = { apikey: key, "Content-Type": "application/json" };
  if (publicKeyType(key) === "anon") headers.Authorization = "Bearer " + key;
  let r;
  try {
    r = await fetch(SUPABASE + "/rest/v1/rpc/pending_lead_count", {
      method: "POST",
      headers,
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw new Error("could not connect to the count-only database endpoint");
  }
  if (!r.ok) throw new Error("pending_lead_count answered HTTP " + r.status);
  const n = await r.json().catch(() => null);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("pending_lead_count returned something that is not a count");
  return n;
}

const titleCount = (t) => Number((t.match(/:\s*(\d+)\s+quote request/) || [])[1] || 0);

async function main() {
  gh("label", "create", LABEL, "--color", "B60205", "--description", "A wine.equipment quote request is waiting", "--force");
  const brokenTitle = "wine.equipment lead alarm cannot reach the database";

  let n;
  try {
    n = await pendingCount();
  } catch (err) {
    console.log(`alarm broken: ${err.message}`);
    process.exitCode = 1; // failing the read stays red even when the incident issue already exists
    if (!openIssues().some((i) => i.title === brokenTitle)) {
      gh("issue", "create", "--label", LABEL, "--title", brokenTitle, "--body",
        `@${OWNER} — the hourly lead check could not read the count of waiting quote requests: ${err.message}.\n\n` +
        "Until this is fixed, nothing in the cloud is watching for new leads. Ask Claude to look at " +
        "`scripts/lead_alarm.mjs` and `public.pending_lead_count()`. This issue closes itself when the check works again.");
    }
    return;
  }

  const open = openIssues();
  for (const i of open.filter((i) => i.title === brokenTitle)) gh("issue", "close", String(i.number), "--comment", "The lead check reaches the database again.");
  const alerts = open.filter((i) => i.title !== brokenTitle);

  const effective = Math.max(n, SIMULATE);
  const test = SIMULATE > 0 && SIMULATE >= n;
  console.log(`waiting quote requests: ${n}${SIMULATE ? ` (simulated ${SIMULATE})` : ""}`);

  if (effective === 0) {
    for (const i of alerts) gh("issue", "close", String(i.number), "--comment", "Every waiting quote request is now marked handled.");
    return;
  }

  const title = `${test ? "TEST — " : ""}wine.equipment: ${effective} quote request${effective === 1 ? "" : "s"} waiting`;
  const body =
    `@${OWNER} — ${effective} quote request${effective === 1 ? " has" : "s have"} not been marked handled.` +
    (test ? " **This is a test of the alarm; no real request is waiting.**" : " The site promises a reply within one business day.") +
    "\n\nRead them in Supabase:\n\n```sql\nSELECT name, email, company, created_at, message\nFROM public.inquiries WHERE notified_at IS NULL ORDER BY created_at;\n```\n\n" +
    "or ask Claude. Nothing about the request itself is ever written here — this repository is public. " +
    "The issue closes itself once every request has `notified_at` set.";

  if (alerts.length === 0) {
    gh("issue", "create", "--label", LABEL, "--title", title, "--body", body);
    process.exitCode = 1;
  } else if (effective > titleCount(alerts[0].title)) {
    gh("issue", "edit", String(alerts[0].number), "--title", title);
    gh("issue", "comment", String(alerts[0].number), "--body", `@${OWNER} — now ${effective} waiting.`);
    process.exitCode = 1;
  } else {
    console.log(`already alerted (issue #${alerts[0].number}); not repeating`);
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
