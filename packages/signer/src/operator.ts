/**
 * The operator surface (Phase G, slice 1): node-local wallet analytics and
 * rails visibility, served BY the signer itself — no new service, no build
 * step, no CDN, no trackers. Everything here obeys the binding privacy
 * rule from events.ts: aggregates only, subjects are COUNTED never listed,
 * and in sovereign mode nothing leaves the node (the dashboard fetches
 * same-origin JSON and renders locally).
 *
 * Auth is a dedicated `SIGNER_OPERATOR_TOKEN` — deliberately NOT an OIDC
 * class: operating the node and being a member are different roles, and
 * the keystone must not be a dependency for reading the node's own
 * dashboard during an incident. Absent token ⇒ the whole surface is 404,
 * fail-closed, same pattern as sponsorship without budgets.
 */
import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { UsageEvent } from "./events.js";

export interface OperatorMetrics {
  generatedAt: string;
  windowDays: number;
  totals: {
    accountsCreated: number;
    messagesSigned: number;
    userOpsSigned: number;
    userOpsSponsored: number;
  };
  /** Distinct subjects with ANY successful action in the trailing 1/7/30
   * days — counted, never listed. */
  activeSubjects: { day: number; week: number; month: number };
  /** One bucket per UTC day, oldest first, zero-filled. */
  daily: Array<{
    date: string;
    accountsCreated: number;
    messagesSigned: number;
    userOpsSigned: number;
    userOpsSponsored: number;
  }>;
  sponsoredByChain: Array<{ chainId: number; count: number }>;
}

const DAY_MS = 86_400_000;
export const MAX_WINDOW_DAYS = 365;

function utcDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export function aggregateUsage(events: UsageEvent[], opts: { days: number; now?: number }): OperatorMetrics {
  const now = opts.now ?? Date.now();
  const days = Math.max(1, Math.min(MAX_WINDOW_DAYS, Math.floor(opts.days)));
  const windowStart = now - days * DAY_MS;

  const totals = { accountsCreated: 0, messagesSigned: 0, userOpsSigned: 0, userOpsSponsored: 0 };
  const daily = new Map<string, OperatorMetrics["daily"][number]>();
  for (let i = days - 1; i >= 0; i--) {
    const date = utcDay(now - i * DAY_MS);
    daily.set(date, { date, accountsCreated: 0, messagesSigned: 0, userOpsSigned: 0, userOpsSponsored: 0 });
  }
  const activeDay = new Set<string>();
  const activeWeek = new Set<string>();
  const activeMonth = new Set<string>();
  const byChain = new Map<number, number>();

  for (const event of events) {
    const ts = Date.parse(event.at);
    if (Number.isNaN(ts) || ts < windowStart || ts > now) continue;

    const bucket = daily.get(utcDay(ts));
    if (event.kind === "account.created") {
      totals.accountsCreated += 1;
      if (bucket) bucket.accountsCreated += 1;
    } else if (event.kind === "message.signed") {
      totals.messagesSigned += 1;
      if (bucket) bucket.messagesSigned += 1;
    } else if (event.kind === "userop.signed") {
      totals.userOpsSigned += 1;
      if (bucket) bucket.userOpsSigned += 1;
    } else if (event.kind === "userop.sponsored") {
      totals.userOpsSponsored += 1;
      if (bucket) bucket.userOpsSponsored += 1;
      if (event.chainId !== undefined) byChain.set(event.chainId, (byChain.get(event.chainId) ?? 0) + 1);
    }

    // Strictly greater-than: an event exactly one window ago belongs to
    // the previous window, not this one.
    if (ts > now - DAY_MS) activeDay.add(event.subject);
    if (ts > now - 7 * DAY_MS) activeWeek.add(event.subject);
    if (ts > now - 30 * DAY_MS) activeMonth.add(event.subject);
  }

  return {
    generatedAt: new Date(now).toISOString(),
    windowDays: days,
    totals,
    activeSubjects: { day: activeDay.size, week: activeWeek.size, month: activeMonth.size },
    daily: [...daily.values()],
    sponsoredByChain: [...byChain.entries()].map(([chainId, count]) => ({ chainId, count })).sort((a, b) => a.chainId - b.chainId),
  };
}

/** Reads a `FileEventSink` JSONL file. Missing file = no events yet (a
 * fresh node), never an error; a malformed line (crash mid-append) is
 * skipped, matching the sink's own "corrupt at most the newest record"
 * durability story. */
export async function readJsonlEvents(path: string): Promise<UsageEvent[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const events: UsageEvent[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as UsageEvent;
      if (typeof parsed?.at === "string" && typeof parsed?.kind === "string" && typeof parsed?.subject === "string") {
        events.push(parsed);
      }
    } catch {
      // skip — see doc comment
    }
  }
  return events;
}

/** Constant-time bearer check. Length mismatch short-circuits, which leaks
 * only the token's length — acceptable for a random operator secret. */
export function verifyOperatorToken(header: string | undefined, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const presented = Buffer.from(header.slice("Bearer ".length).trim(), "utf8");
  const expected = Buffer.from(token, "utf8");
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(presented, expected);
}

/**
 * The dashboard page: self-contained HTML + inline CSS/SVG/JS, English (an
 * operator/infra surface). Contains NO data and NO secrets — it prompts
 * for the operator token once (sessionStorage) and fetches the same-origin
 * JSON endpoints. Charts follow the dataviz method: single validated hue
 * (#2a78d6 light / #3987e5 dark), small multiples with facet titles
 * carrying identity (no legend needed for single series), thin rounded
 * bars on a recessive grid, per-mark hover tooltip, aggregates only —
 * and never a raw wallet address anywhere (standing product rule).
 */
export function operatorHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Netizen Account — Operator</title>
<style>
:root{color-scheme:light;--surface:#fcfcfb;--card:#ffffff;--text:#0b0b0b;--text-2:#52514e;--line:#e4e3df;--series:#2a78d6;--accent:#2a78d6}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--surface:#1a1a19;--card:#232322;--text:#ffffff;--text-2:#c3c2b7;--line:#3a3a38;--series:#3987e5;--accent:#3987e5}}
*{box-sizing:border-box;margin:0}
body{background:var(--surface);color:var(--text);font:14px/1.5 system-ui,sans-serif;padding:24px;max-width:1080px;margin:0 auto}
h1{font-size:18px;margin-bottom:2px}
.sub{color:var(--text-2);margin-bottom:20px}
.tabs{display:flex;gap:8px;margin-bottom:20px}
.tabs button{background:none;border:1px solid var(--line);color:var(--text-2);padding:6px 14px;border-radius:999px;cursor:pointer;font:inherit}
.tabs button.on{border-color:var(--accent);color:var(--text)}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:20px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px}
.tile .v{font-size:26px;font-weight:650;font-variant-numeric:tabular-nums}
.tile .k{color:var(--text-2);font-size:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px}
.card h3{font-size:13px;font-weight:600;margin-bottom:8px}
svg{display:block;width:100%;height:96px}
.bar{fill:var(--series)}
.hit{fill:transparent}
.gridline{stroke:var(--line);stroke-width:1}
.hbar{fill:var(--series)}
.hlabel{fill:var(--text-2);font-size:11px}
.hval{fill:var(--text);font-size:11px;font-variant-numeric:tabular-nums}
#tip{position:fixed;pointer-events:none;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:4px 8px;font-size:12px;display:none;z-index:9}
dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 16px}
dt{color:var(--text-2)}
dd{font-family:ui-monospace,monospace;font-size:12px;word-break:break-all}
pre{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px;overflow-x:auto;font-size:12px;margin-bottom:12px}
#gate{max-width:360px;margin:80px auto;text-align:center}
#gate input{width:100%;padding:8px;margin:12px 0;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--text);font:inherit}
#gate button,#days{background:var(--accent);color:#fff;border:none;border-radius:8px;padding:8px 16px;cursor:pointer;font:inherit}
#days{background:none;border:1px solid var(--line);color:var(--text)}
.err{color:#e34948}
section{display:none}section.on{display:block}
.row{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}
</style>
</head>
<body>
<div id="gate">
  <h1>Netizen Account — Operator</h1>
  <p class="sub">This node's wallet analytics stay on this node.</p>
  <input id="tok" type="password" placeholder="Operator token" autocomplete="off">
  <button id="go">Open dashboard</button>
  <p id="gate-err" class="err"></p>
</div>
<div id="app" style="display:none">
  <div class="row">
    <div><h1>Netizen Account</h1><div class="sub" id="node-sub">Operator dashboard — node-local, aggregates only</div></div>
    <select id="days"><option value="7">7 days</option><option value="30" selected>30 days</option><option value="90">90 days</option></select>
  </div>
  <div class="tabs">
    <button data-tab="overview" class="on">Overview</button>
    <button data-tab="rails">Rails</button>
    <button data-tab="integrate">Integrate</button>
  </div>
  <section id="overview" class="on">
    <div class="tiles" id="tiles"></div>
    <div class="grid" id="charts"></div>
    <div class="card" style="margin-top:12px"><h3>Sponsored operations by chain</h3><div id="bychain"></div></div>
  </section>
  <section id="rails"><div class="card"><h3>Account rails (public chain constants — infrastructure addresses, never user addresses)</h3><dl id="rails-dl"></dl></div></section>
  <section id="integrate">
    <pre>pnpm add @ortis-protocol/accounts</pre>
    <pre id="snippet"></pre>
    <pre># Create an account for the signed-in member
curl -X POST "$SIGNER_URL/v1/accounts" -H "Authorization: Bearer $OIDC_ACCESS_TOKEN"</pre>
  </section>
</div>
<div id="tip"></div>
<script>
const $=(s)=>document.querySelector(s);
const tokenKey="netizen-operator-token";
const authed=(path)=>fetch(path,{headers:{authorization:"Bearer "+sessionStorage.getItem(tokenKey)}});
const fmt=(n)=>n.toLocaleString("en-US");
document.querySelectorAll(".tabs button").forEach(b=>b.onclick=()=>{
  document.querySelectorAll(".tabs button").forEach(x=>x.classList.toggle("on",x===b));
  document.querySelectorAll("section").forEach(s=>s.classList.toggle("on",s.id===b.dataset.tab));
});
const tip=$("#tip");
function hover(el,text){el.addEventListener("mousemove",e=>{tip.style.display="block";tip.textContent=text;tip.style.left=(e.clientX+12)+"px";tip.style.top=(e.clientY-10)+"px"});el.addEventListener("mouseleave",()=>tip.style.display="none")}
function barChart(daily,key,label){
  const w=230,h=96,pad=2,max=Math.max(1,...daily.map(d=>d[key]));
  const bw=Math.max(2,Math.floor(w/daily.length)-2);
  const ns="http://www.w3.org/2000/svg";
  const svg=document.createElementNS(ns,"svg");svg.setAttribute("viewBox","0 0 "+w+" "+h);
  const grid=document.createElementNS(ns,"line");
  grid.setAttribute("x1",0);grid.setAttribute("x2",w);grid.setAttribute("y1",h-1);grid.setAttribute("y2",h-1);grid.setAttribute("class","gridline");
  svg.appendChild(grid);
  daily.forEach((d,i)=>{
    const bh=Math.round((h-8)*d[key]/max),x=i*(w/daily.length)+1;
    const r=document.createElementNS(ns,"rect");
    r.setAttribute("x",x);r.setAttribute("y",h-1-bh);r.setAttribute("width",bw);r.setAttribute("height",Math.max(bh,d[key]?2:0));r.setAttribute("rx",2);r.setAttribute("class","bar");
    svg.appendChild(r);
    const hit=document.createElementNS(ns,"rect");
    hit.setAttribute("x",x-1);hit.setAttribute("y",0);hit.setAttribute("width",bw+2);hit.setAttribute("height",h);hit.setAttribute("class","hit");
    hover(hit,d.date+" — "+fmt(d[key])+" "+label);
    svg.appendChild(hit);
  });
  return svg;
}
function render(m,cfg){
  $("#tiles").innerHTML="";
  const tiles=[["Accounts created",m.totals.accountsCreated],["Active (day)",m.activeSubjects.day],["Active (week)",m.activeSubjects.week],["Active (month)",m.activeSubjects.month],["UserOps signed",m.totals.userOpsSigned],["UserOps sponsored",m.totals.userOpsSponsored]];
  for(const [k,v] of tiles){const t=document.createElement("div");t.className="tile";t.innerHTML='<div class="v">'+fmt(v)+'</div><div class="k">'+k+"</div>";$("#tiles").appendChild(t)}
  $("#charts").innerHTML="";
  const facets=[["accountsCreated","Accounts created"],["messagesSigned","Messages signed"],["userOpsSigned","UserOps signed"],["userOpsSponsored","UserOps sponsored"]];
  for(const [key,label] of facets){const c=document.createElement("div");c.className="card";c.innerHTML="<h3>"+label+" / day</h3>";c.appendChild(barChart(m.daily,key,label.toLowerCase()));$("#charts").appendChild(c)}
  const bc=$("#bychain");bc.innerHTML="";
  const maxC=Math.max(1,...m.sponsoredByChain.map(r=>r.count));
  if(!m.sponsoredByChain.length)bc.innerHTML='<div class="sub">No sponsored operations in this window.</div>';
  for(const r of m.sponsoredByChain){
    const ns="http://www.w3.org/2000/svg";const svg=document.createElementNS(ns,"svg");svg.setAttribute("viewBox","0 0 600 22");svg.style.height="22px";
    const t=document.createElementNS(ns,"text");t.setAttribute("x",0);t.setAttribute("y",15);t.setAttribute("class","hlabel");t.textContent="chain "+r.chainId;svg.appendChild(t);
    const bar=document.createElementNS(ns,"rect");bar.setAttribute("x",80);bar.setAttribute("y",5);bar.setAttribute("height",12);bar.setAttribute("rx",4);bar.setAttribute("width",Math.max(4,460*r.count/maxC));bar.setAttribute("class","hbar");hover(bar,"chain "+r.chainId+" — "+fmt(r.count)+" sponsored ops");svg.appendChild(bar);
    const v=document.createElementNS(ns,"text");v.setAttribute("x",550);v.setAttribute("y",15);v.setAttribute("class","hval");v.textContent=fmt(r.count);svg.appendChild(v);
    bc.appendChild(svg);
  }
  const dl=$("#rails-dl");dl.innerHTML="";
  const rows=[["EntryPoint",cfg.accountConfig.entryPoint],["Kernel factory",cfg.accountConfig.factory],["Kernel implementation",cfg.accountConfig.implementation],["Root validator",cfg.accountConfig.validator]];
  if(cfg.sponsorship){
    rows.push(["Voucher ceiling (wei)",cfg.sponsorship.maxVoucherWei]);
    for(const [chain,addr] of Object.entries(cfg.sponsorship.paymasters))rows.push(["Paymaster (chain "+chain+")",addr]);
    for(const b of cfg.sponsorship.budgets)rows.push(["Daily gas cap chain "+b.chainId+" (wei)",b.dailyCapWei]);
  }else{rows.push(["Sponsorship","not configured on this node"])}
  for(const [k,v] of rows){const dt=document.createElement("dt");dt.textContent=k;const dd=document.createElement("dd");dd.textContent=v;dl.appendChild(dt);dl.appendChild(dd)}
  $("#snippet").textContent=['import { createNodeAccountClient } from "@ortis-protocol/accounts";','','const account = await createNodeAccountClient(manifest, { token });','const { userOpHash } = await account.sendUserOperation(100, [',' { to: recipient, value: 1000000000000000n },',']);','await account.waitForUserOperationReceipt(100, userOpHash);'].join("\\n");
}
async function load(){
  const days=$("#days").value;
  const [mRes,cRes]=await Promise.all([authed("/v1/operator/metrics?days="+days),authed("/v1/operator/config")]);
  if(mRes.status===401||cRes.status===401){sessionStorage.removeItem(tokenKey);$("#app").style.display="none";$("#gate").style.display="block";$("#gate-err").textContent="Token rejected.";return}
  render(await mRes.json(),await cRes.json());
  $("#gate").style.display="none";$("#app").style.display="block";
}
$("#go").onclick=()=>{sessionStorage.setItem(tokenKey,$("#tok").value.trim());load()};
$("#tok").addEventListener("keydown",e=>{if(e.key==="Enter")$("#go").click()});
$("#days").onchange=load;
if(sessionStorage.getItem(tokenKey))load();
</script>
</body>
</html>`;
}
