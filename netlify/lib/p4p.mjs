// Pay for performance (P4P), built only from what's already recorded:
// - Homeworks visits: labor lines (budgeted hours × hourly price) = labor revenue.
// - Crew clock job time on each visit: who gets which share of that visit.
// - Shop clock: each person's paid day (clock-in to clock-out, lunch taken out).
// - Shop work marked in the crew clock: paid at base wage, kept out of efficiency.
//
// Rules (Mike Andes' P4P, set up for J-Brothers):
// - P4P for a visit = labor revenue × each person's share of the time on it × crew share %.
// - One-day visits count on the day they were worked. A visit worked on more than one
//   day (a project) counts on its last work day, once it's Complete in Homeworks.
// - Over the pay period each person gets the higher of: total P4P, or base pay.
//   The difference is "performance dollars"; only those can be taken back (yellow slips).
// - Salaried people (owners) still count in the split, so their part stays with the
//   business, but they aren't paid P4P.
import { gql } from "./homeworks.mjs";
import { getJSON, setJSON } from "./store.mjs";
import { summarizeDay, startOfDay, dateKey, addDays, mondayOf } from "./payroll.mjs";

const r2 = (x) => Math.round(x * 100) / 100;
const r4 = (x) => Math.round(x * 10000) / 10000;
const HOUR = 3600_000;

// ---------- settings ----------

export const DEFAULTS = {
  pct: 28,                 // crew share of labor revenue
  otWeek: false,           // the payroll page pays straight time; turn on to add overtime
  otAfter: 40, otMult: 1.5,
  pmRate: 1.5, pmMin: 49,  // project manager bonus: $ per budgeted hour on jobs this big or bigger
  maxHourly: 200,          // a line priced above this is a flat price, not an hourly rate
  off: null,               // user ids not paid P4P (salaried); null = owners + the defaults below
  items: {},               // item name -> true/false to force a line in or out
};
const DEFAULT_OFF = [22206, 22207, 34494]; // John and James (salaried), Oscar (paid separately)

export async function getSettings(people) {
  const s = { ...DEFAULTS, ...(await getJSON("p4p-settings", {})) };
  s.items = s.items || {};
  if (!Array.isArray(s.off)) s.off = [...new Set([...(people || []).filter((p) => p.role === "OWNER").map((p) => p.id), ...DEFAULT_OFF])];
  return s;
}

export async function saveSettings(patch, people) {
  const cur = await getSettings(people);
  const n = (v, lo, hi, d) => (Number.isFinite(Number(v)) && Number(v) >= lo && Number(v) <= hi ? Number(v) : d);
  const next = {
    pct: n(patch.pct, 1, 90, cur.pct),
    otWeek: patch.otWeek == null ? cur.otWeek : !!patch.otWeek,
    otAfter: n(patch.otAfter, 1, 80, cur.otAfter),
    otMult: n(patch.otMult, 1, 3, cur.otMult),
    pmRate: n(patch.pmRate, 0, 20, cur.pmRate),
    pmMin: n(patch.pmMin, 1, 1000, cur.pmMin),
    maxHourly: n(patch.maxHourly, 20, 1000, cur.maxHourly),
    off: Array.isArray(patch.off) ? patch.off.map(Number).filter(Boolean) : cur.off,
    items: patch.items && typeof patch.items === "object" ? patch.items : cur.items,
  };
  await setJSON("p4p-settings", next);
  return next;
}

// ---------- which lines count ----------

// Labor lines with budgeted hours count. Materials, dump fees and other ITEM lines never
// count, even if someone put budgeted hours on them. Flat-price lines (e.g. a $2,800 tree
// removal) don't count either. The settings can force any line name in or out.
export function lineCounts(li, settings) {
  const name = li.name || li.item?.name || "";
  const forced = settings.items[name];
  const bh = Number(li.budgetedHours) || 0, price = Number(li.price) || 0;
  if (forced === false) return { counts: false, why: "Turned off in settings" };
  if (bh <= 0) return { counts: false, why: "No budgeted hours" };
  if (forced === true) return { counts: true };
  const type = li.item?.type || "";
  if (!["SERVICE", "LABOR"].includes(type)) return { counts: false, why: "Material or fee", flag: `"${name}" is a material or fee line but has ${bh} budgeted hours. It doesn't count toward P4P.` };
  if (price > settings.maxHourly) return { counts: false, why: "Flat price", flag: `"${name}" is priced at $${price} (a flat price, not an hourly rate), so it doesn't count. Turn it on in settings if it should.` };
  return { counts: true };
}

// ---------- data ----------

async function fetchPeople() {
  const d = await gql(`{ users(where: { isDeleted: false }) { id firstName lastName role rate inactiveDate } }`);
  return d.users.map((u) => ({ id: u.id, name: `${u.firstName} ${u.lastName}`.trim(), first: u.firstName, role: u.role, rate: Number(u.rate) || 0, inactive: !!u.inactiveDate }));
}

async function fetchEntries(fromMs, toMs) {
  const d = await gql(
    `query($from: DateTime!, $to: DateTime!) { timeEntries(where: { startedAt: { gte: $from, lt: $to } }, take: 50000) { id userId type eventId startedAt endedAt notes } }`,
    { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() }
  );
  return d.timeEntries.filter((e) => { const t = Date.parse(e.startedAt); return t >= fromMs && t < toMs; });
}

const EVENT_FIELDS = `id title status startDate endDate budgetedHours customer { fullName }
  users { id firstName }
  lineItems { id name quantity price budgetedHours item { id type name } }
  timeEntries { id userId startedAt endedAt }`;

async function fetchEvents(ids, from, to) {
  const byDate = await gql(
    `query($a: Date!, $b: Date!) { events(where: { isDeleted: false, startDate: { gte: $a, lte: $b } }, take: 2000) { id status } }`,
    { a: from, b: to }
  );
  const all = [...new Set([...ids, ...byDate.events.filter((e) => e.status !== "CANCELLED").map((e) => e.id)])];
  const out = [];
  for (let i = 0; i < all.length; i += 100) {
    const d = await gql(`query($ids: [SafeInt!]) { events(where: { id: { in: $ids } }, take: 100) { ${EVENT_FIELDS} } }`, { ids: all.slice(i, i + 100) });
    out.push(...d.events);
  }
  return out;
}

// ---------- the math ----------

function weekOT(daysHours, s) {
  // daysHours: [[date, hours]] -> { reg, ot } with overtime per Monday–Sunday week
  const wk = {};
  for (const [d, h] of daysHours) wk[mondayOf(d)] = (wk[mondayOf(d)] || 0) + h;
  let reg = 0, ot = 0;
  for (const h of Object.values(wk)) {
    if (s.otWeek) { reg += Math.min(h, s.otAfter); ot += Math.max(0, h - s.otAfter); } else reg += h;
  }
  return { reg, ot };
}

// Pure calculation, so it can be tested without Homeworks.
export function computeP4P({ from, to, people, entries, events, shop = [], shopRunning = {}, adj = {}, notes = {}, pm = {}, settings, nowMs = Date.now() }) {
  const s = settings;
  const todayKey = dateKey(nowMs);
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  const inRange = (d) => d >= from && d <= to;
  const person = new Map(people.map((p) => [p.id, p]));
  const flags = [];

  // Each person's worked days from all their timers (job + shop/drive), lunch already cut.
  const byUserDay = {};
  for (const e of entries) {
    const day = dateKey(Date.parse(e.startedAt));
    ((byUserDay[e.userId] ||= {})[day] ||= []).push(e);
  }

  // Shop work per person per day (hours).
  const shopH = {};
  const addShop = (uid, start, end) => {
    const day = dateKey(start);
    if (!inRange(day)) return;
    const k = `${day}:${uid}`;
    shopH[k] = (shopH[k] || 0) + Math.max(0, end - start) / HOUR;
  };
  for (const x of shop) addShop(x.userId, x.start, x.end);
  for (const [uid, x] of Object.entries(shopRunning)) addShop(Number(uid), x.start, nowMs);

  // Visits.
  const visits = [];
  const credit = {}; // "day:uid" -> [{ eventId, ... }]
  const pending = [];
  for (const ev of events) {
    if (ev.status === "CANCELLED" || ev.status === "SKIPPED" || ev.status === "WAITLISTED") continue;
    const lines = ev.lineItems.map((li) => {
      const c = lineCounts(li, s);
      if (c.flag && (Number(li.budgetedHours) || 0) > 0) flags.push({ kind: "line", eventId: ev.id, title: ev.title, date: ev.startDate, text: c.flag });
      return { id: li.id, name: li.name, type: li.item?.type || "", bh: Number(li.budgetedHours) || 0, price: Number(li.price) || 0, qty: Number(li.quantity) || 0, counts: c.counts, why: c.why || "" };
    });
    const counted = lines.filter((l) => l.counts);
    const bh = r4(counted.reduce((a, l) => a + l.bh, 0));
    const rev = r2(counted.reduce((a, l) => a + l.bh * l.price, 0));
    const done = ev.timeEntries.filter((t) => t.endedAt);
    const hoursBy = {};
    const workDays = new Set();
    for (const t of done) {
      const h = (Date.parse(t.endedAt) - Date.parse(t.startedAt)) / HOUR;
      if (h <= 0) continue;
      hoursBy[t.userId] = (hoursBy[t.userId] || 0) + h;
      workDays.add(dateKey(Date.parse(t.startedAt)));
    }
    const running = ev.timeEntries.some((t) => !t.endedAt);
    const sortedDays = [...workDays].sort();
    const isProject = (ev.endDate && ev.endDate > ev.startDate) || workDays.size > 1;
    const creditDate = sortedDays.at(-1) || ev.startDate;
    const total = Object.values(hoursBy).reduce((a, b) => a + b, 0);

    // Shares: by job time from the crew clock. No job time at all: split evenly between
    // the people assigned who were on the clock that day.
    let shares = {}, shareFrom = "time";
    if (total > 0) for (const [u, h] of Object.entries(hoursBy)) shares[u] = h / total;
    else {
      const worked = ev.users.map((u) => u.id).filter((u) => byUserDay[u]?.[creditDate]);
      if (worked.length) { for (const u of worked) shares[u] = 1 / worked.length; shareFrom = "even"; }
      else shareFrom = "none";
    }
    const pmPool = bh >= s.pmMin ? r2(s.pmRate * bh) : 0;
    const pmSplit = pm[ev.id] || {};
    const pmSum = Object.values(pmSplit).reduce((a, b) => a + (Number(b) || 0), 0);

    const closed = ev.status === "CLOSED";
    const payable = (!isProject || closed) && rev > 0;
    const v = {
      id: ev.id, title: ev.title, customer: ev.customer?.fullName || "", status: ev.status, startDate: ev.startDate, endDate: ev.endDate,
      isProject, creditDate, workDays: sortedDays, bh, rev, lines, hours: r4(total), used: bh ? r4(total / bh) : 0, running,
      shareFrom, payable, pmPool,
      crew: Object.entries(shares).map(([u, sh]) => {
        const p = person.get(Number(u));
        const pct = p && !s.off.includes(p.id) ? s.pct : 0;
        return {
          userId: Number(u), name: p?.name || `User ${u}`, hours: r4(hoursBy[u] || 0), share: r4(sh),
          bh: r4(bh * sh), rev: r2(rev * sh), p4p: r2((rev * sh * pct) / 100), salaried: !pct,
          pm: pmSum && pct ? r2((pmPool * (Number(pmSplit[u]) || 0)) / pmSum) : 0, pmPct: Number(pmSplit[u]) || 0,
        };
      }),
    };
    if (!workDays.size && !inRange(ev.startDate)) continue;
    const touches = sortedDays.some(inRange) || inRange(ev.startDate);
    if (!touches) continue;
    visits.push(v);
    if (rev > 0 && shareFrom === "none" && creditDate < todayKey)
      flags.push({ kind: "noTime", eventId: ev.id, title: ev.title, date: creditDate, text: `"${ev.title}" has labor revenue but no job time and nobody assigned was on the clock that day, so no one gets credit for it yet.` });
    if (rev > 0 && shareFrom === "even")
      flags.push({ kind: "even", eventId: ev.id, title: ev.title, date: creditDate, text: `"${ev.title}" has no crew clock time, so it was split evenly between the people assigned.` });
    if (payable && inRange(creditDate)) {
      for (const c of v.crew) ((credit[`${creditDate}:${c.userId}`] ||= [])).push({ eventId: v.id, title: v.title, isProject, bh: c.bh, rev: c.rev, p4p: c.p4p, pm: c.pm, share: c.share, hours: c.hours, rate: counted[0]?.price || 0 });
    } else if (isProject && !closed && rev > 0 && sortedDays.some(inRange)) {
      pending.push({ eventId: v.id, title: v.title, rev, bh, hours: v.hours, crew: v.crew.map((c) => ({ name: c.name, p4p: c.p4p })) });
    }
  }

  // People.
  const projectIds = new Set(visits.filter((v) => v.isProject).map((v) => v.id));
  const out = [];
  for (const p of people) {
    const mine = byUserDay[p.id] || {};
    const hasCredit = Object.keys(credit).some((k) => k.endsWith(`:${p.id}`));
    if (!Object.keys(mine).some(inRange) && !hasCredit) continue;
    const onP4P = !s.off.includes(p.id);
    const rows = days.map((d) => {
      const list = mine[d];
      const sum = list ? summarizeDay(d, list, [], null, todayKey) : null;
      const clocked = sum ? sum.raw : 0;
      const sh = Math.min(shopH[`${d}:${p.id}`] || 0, clocked);
      const cr = credit[`${d}:${p.id}`] || [];
      const a = (adj[`${d}:${p.id}`] || []).map((x) => ({ ...x, value: r2(x.t === "trainer" ? Number(x.amt) * clocked : Number(x.amt)) }));
      const vP4P = cr.reduce((t, c) => t + c.p4p + c.pm, 0);
      const adjP4P = a.filter((x) => x.to !== "Payroll Bonus").reduce((t, x) => t + x.value, 0);
      const bonus = a.filter((x) => x.to === "Payroll Bonus").reduce((t, x) => t + x.value, 0);
      const shopPay = onP4P ? sh * p.rate : 0;
      const bh = cr.reduce((t, c) => t + c.bh, 0);
      const projectH = (list || []).filter((e) => e.eventId && e.endedAt && projectIds.has(e.eventId)).reduce((t, e) => t + (Date.parse(e.endedAt) - Date.parse(e.startedAt)) / HOUR, 0);
      const n = notes[`${d}:${p.id}`] || {};
      return {
        date: d, worked: !!sum, in: sum?.in || "", out: sum?.out || "", running: !!sum?.running, lunch: sum?.lunch || "",
        clocked: r4(clocked), shop: r4(sh), effHours: r4(Math.max(0, clocked - sh)), bh: r4(bh), rev: r2(cr.reduce((t, c) => t + c.rev, 0)),
        credit: cr, adj: a, shopPay: r2(shopPay),
        p4p: onP4P ? r2(vP4P + adjP4P + shopPay) : 0, bonus: r2(bonus), base: r2(clocked * p.rate),
        projectH: r4(projectH), noteEmp: n.noteEmp || "", late: !!n.late,
        slips: a.filter((x) => x.slip).length,
      };
    });
    const worked = rows.filter((r) => r.worked || r.credit.length || r.adj.length);
    const { reg, ot } = weekOT(rows.map((r) => [r.date, r.clocked]), s);
    const base = r2(reg * p.rate + ot * p.rate * s.otMult);
    const p4p = r2(rows.reduce((t, r) => t + r.p4p, 0));
    const bonus = r2(rows.reduce((t, r) => t + r.bonus, 0));
    const hours = reg + ot;
    const effHours = rows.reduce((t, r) => t + r.effHours, 0);
    const bh = rows.reduce((t, r) => t + r.bh, 0);
    const rev = rows.reduce((t, r) => t + r.rev, 0);
    const pay = onP4P ? r2(Math.max(p4p, base) + bonus) : r2(base + bonus);
    out.push({
      id: p.id, name: p.name, first: p.first, role: p.role, rate: p.rate, onP4P, inactive: p.inactive,
      days: rows, workedDays: worked.length,
      totals: {
        hours: r4(hours), reg: r4(reg), ot: r4(ot), shop: r4(rows.reduce((t, r) => t + r.shop, 0)), bh: r4(bh), rev: r2(rev),
        base, p4p, bonus, perf: onP4P ? r2(Math.max(0, p4p - base)) : 0, pay,
        payrollBonus: onP4P ? r2(Math.max(0, p4p - base) + bonus) : bonus,
        eff: effHours ? r4(bh / effHours) : 0, phe: hours && onP4P ? r2(p4p / hours) : 0, ehr: hours ? r2(rev / hours) : 0,
        slips: rows.reduce((t, r) => t + r.slips, 0),
      },
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));

  const clockedIn = [];
  for (const p of people) {
    const today = (byUserDay[p.id] || {})[todayKey] || [];
    const open = today.filter((e) => !e.endedAt);
    if (open.length) clockedIn.push({ id: p.id, name: p.name, since: today.map((e) => e.startedAt).sort()[0] });
  }

  return { from, to, today: todayKey, settings: s, people: out, visits: visits.sort((a, b) => b.creditDate.localeCompare(a.creditDate)), pending, flags, clockedIn };
}

export async function p4pPeriod(from, to, { nowMs = Date.now() } = {}) {
  const people = await fetchPeople();
  const settings = await getSettings(people);
  const fromMs = startOfDay(from), toMs = startOfDay(addDays(to, 1));
  const entries = await fetchEntries(fromMs, toMs);
  const ids = [...new Set(entries.filter((e) => e.eventId).map((e) => e.eventId))];
  const [events, shop, shopRunning, adj, notes, pm] = await Promise.all([
    fetchEvents(ids, from, to), getJSON("crew-shop", []), getJSON("crew-shop-running", {}),
    getJSON("p4p-adj", {}), getJSON("p4p-notes", {}), getJSON("p4p-pm", {}),
  ]);
  return computeP4P({ from, to, people, entries, events, shop: shop.filter((x) => x.end >= fromMs && x.start < toMs), shopRunning, adj, notes, pm, settings, nowMs });
}

export async function p4pPeople() {
  const people = await fetchPeople();
  const settings = await getSettings(people);
  return { people: people.filter((p) => !p.inactive).map((p) => ({ ...p, onP4P: !settings.off.includes(p.id) })), settings };
}

// ---------- edits (adjustments, notes, PM bonus split) ----------

export async function saveAdjustment({ date, userId, op, id, t, amt, to, slip, note }) {
  const all = await getJSON("p4p-adj", {});
  const key = `${date}:${userId}`;
  let list = all[key] || [];
  if (op === "delete") list = list.filter((a) => a.id !== id);
  else {
    const a = {
      id: id || Math.random().toString(36).slice(2, 10), t: ["manual", "trainer", "pm"].includes(t) ? t : "manual",
      amt: r2(Number(amt) || 0), to: to === "Payroll Bonus" ? "Payroll Bonus" : "P4P", slip: !!slip, note: String(note || "").slice(0, 500),
    };
    const i = list.findIndex((x) => x.id === a.id);
    if (i >= 0) list[i] = a; else list.push(a);
  }
  if (list.length) all[key] = list; else delete all[key];
  await setJSON("p4p-adj", all);
  return { ok: true };
}

export async function saveNote({ date, userId, noteEmp, late }) {
  const all = await getJSON("p4p-notes", {});
  const key = `${date}:${userId}`;
  const n = { ...(all[key] || {}) };
  if (noteEmp != null) n.noteEmp = String(noteEmp).slice(0, 1000);
  if (late != null) n.late = !!late;
  if (!n.noteEmp && !n.late) delete all[key]; else all[key] = n;
  await setJSON("p4p-notes", all);
  return { ok: true };
}

export async function savePm({ eventId, split }) {
  const all = await getJSON("p4p-pm", {});
  const clean = {};
  for (const [u, v] of Object.entries(split || {})) if (Number(v) > 0) clean[Number(u)] = Math.min(100, Number(v));
  if (Object.keys(clean).length) all[eventId] = clean; else delete all[eventId];
  await setJSON("p4p-pm", all);
  return { ok: true };
}
