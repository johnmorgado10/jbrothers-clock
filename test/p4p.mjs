// P4P math tests (no Homeworks needed): node test/p4p.mjs
import { computeP4P, DEFAULTS, lineCounts } from "../netlify/lib/p4p.mjs";

let ok = 0, fail = 0;
const t = (name, cond, extra) => { cond ? ok++ : fail++; console.log((cond ? "PASS " : "FAIL ") + name + (cond ? "" : "  " + JSON.stringify(extra))); };
const near = (a, b, tol = 0.011) => Math.abs(a - b) <= tol;

const people = [
  { id: 1, name: "Juan Morgado", first: "Juan", role: "OWNER", rate: 0 },
  { id: 2, name: "John Morgado-Martinez", first: "John", role: "EMPLOYEE", rate: 16.5 },
  { id: 3, name: "Pablo Quilimaco", first: "Pablo", role: "EMPLOYEE", rate: 16.5 },
  { id: 4, name: "Jose A Viñas Lopez", first: "Jose A", role: "EMPLOYEE", rate: 15 },
];
const settings = { ...DEFAULTS, off: [1, 2], items: {} };
const at = (d, hm) => `${d}T${hm}:00-05:00`;
let id = 1;
const E = (userId, d, s, e, eventId = null) => ({ id: id++, userId, type: eventId ? "EVENT_TIMER" : "GLOBAL_TIMER", eventId, startedAt: at(d, s), endedAt: e ? at(d, e) : null, notes: null });

// Mon Dec 7: one-day cleanup, 3 people, 7 h each on the job, 8 h paid day (8:00–16:30, lunch cut).
const entries = [], evA = { id: 100, title: "Fall clean up", status: "CLOSED", startDate: "2026-12-07", endDate: null, customer: { fullName: "A" }, users: [{ id: 1 }, { id: 3 }, { id: 4 }],
  lineItems: [
    { id: 1, name: "Leaf Clean up", price: "70", quantity: "21", budgetedHours: "21", item: { type: "SERVICE" } },
    { id: 2, name: "Dump Fee", price: "120", quantity: "1", budgetedHours: "0", item: { type: "ITEM" } },
    { id: 3, name: "Black Dyed Mulch", price: "40", quantity: "2", budgetedHours: "2", item: { type: "ITEM" } },
    { id: 4, name: "Tree Removal", price: "2800", quantity: "1", budgetedHours: "4", item: { type: "SERVICE" } },
  ], timeEntries: [] };
for (const u of [1, 3, 4]) {
  entries.push(E(u, "2026-12-07", "08:00", "08:30"));
  const a = E(u, "2026-12-07", "08:30", "12:00", 100), b = E(u, "2026-12-07", "12:30", "16:00", 100);
  entries.push(a, b); evA.timeEntries.push(a, b);
  entries.push(E(u, "2026-12-07", "16:00", "16:30"));
}
// Tue–Wed Dec 8–9: a two-day project (Pablo + Jose), 8 h a day each, BH 30 @ $75.
const evB = { id: 200, title: "Paver walkway", status: "OPEN", startDate: "2026-12-08", endDate: "2026-12-09", customer: { fullName: "B" }, users: [{ id: 3 }, { id: 4 }],
  lineItems: [{ id: 5, name: "Miscellaneous Work", price: "75", quantity: "30", budgetedHours: "30", item: { type: "SERVICE" } }], timeEntries: [] };
for (const d of ["2026-12-08", "2026-12-09"]) for (const u of [3, 4]) {
  const a = E(u, d, "08:00", "12:00", 200), b = E(u, d, "12:30", "16:30", 200);
  entries.push(a, b); evB.timeEntries.push(a, b);
}
// Thu Dec 10: Pablo's visit had no crew clock time; split evenly with Jose (both on the clock).
const evC = { id: 300, title: "Gutter Cleaning", status: "CLOSED", startDate: "2026-12-10", endDate: null, customer: { fullName: "C" }, users: [{ id: 3 }, { id: 4 }],
  lineItems: [{ id: 6, name: "Gutter Cleaning", price: "50", quantity: "8", budgetedHours: "8", item: { type: "SERVICE" } }], timeEntries: [] };
for (const u of [3, 4]) entries.push(E(u, "2026-12-10", "08:00", "13:00"));
// Shop work: Pablo, 1 h on Dec 8 (inside his clocked day).
const shop = [{ id: "s1", userId: 3, start: Date.parse(at("2026-12-08", "07:00")), end: Date.parse(at("2026-12-08", "08:00")) }];
entries.push(E(3, "2026-12-08", "07:00", "08:00"));
const adj = { "2026-12-07:3": [{ id: "y1", t: "manual", amt: -20, to: "P4P", slip: true, note: "Missed leaf piles" }],
  "2026-12-08:4": [{ id: "r1", t: "manual", amt: 50, to: "Payroll Bonus", note: "Referral" }, { id: "t1", t: "trainer", amt: 2, to: "P4P", note: "Training" }] };

const base = { from: "2026-12-07", to: "2026-12-13", people, entries, events: [evA, evB, evC], shop, adj, settings, nowMs: Date.parse("2026-12-14T12:00:00-05:00") };
let r = computeP4P(base);
const P = (rr, uid) => rr.people.find((p) => p.id === uid);
const day = (rr, uid, d) => P(rr, uid).days.find((x) => x.date === d);

// Lines
t("labor line counts", lineCounts(evA.lineItems[0], settings).counts === true);
t("dump fee doesn't count", lineCounts(evA.lineItems[1], settings).counts === false);
t("mulch material with BH doesn't count and is flagged", lineCounts(evA.lineItems[2], settings).counts === false && r.flags.some((f) => /Black Dyed Mulch/.test(f.text)), r.flags);
t("flat-price tree removal doesn't count and is flagged", lineCounts(evA.lineItems[3], settings).counts === false && r.flags.some((f) => /Tree Removal/.test(f.text)));
const vA = r.visits.find((v) => v.id === 100);
t("visit labor revenue = BH × price of counted lines", vA.rev === 1470 && vA.bh === 21, vA);

// One-day visit split by job time
t("Pablo gets a third of the cleanup: 490 × 28% = 137.20", near(day(r, 3, "2026-12-07").credit[0].p4p, 137.2), day(r, 3, "2026-12-07"));
t("Juan (owner, salaried) counts in the split but earns no P4P", vA.crew.find((c) => c.userId === 1).share > 0.33 && day(r, 1, "2026-12-07").p4p === 0, vA.crew);
t("yellow slip comes off Pablo's P4P that day", near(day(r, 3, "2026-12-07").p4p, 117.2), day(r, 3, "2026-12-07"));
t("paid day = 8 h with the lunch gap", near(day(r, 3, "2026-12-07").clocked, 8), day(r, 3, "2026-12-07").clocked);
t("efficiency for the day = 7 BH / 8 h", near(day(r, 3, "2026-12-07").bh / day(r, 3, "2026-12-07").effHours, 7 / 8, 0.001));

// Project still open: waits
t("open project isn't paid yet", !day(r, 3, "2026-12-09").credit.length && r.pending.some((p) => p.eventId === 200), r.pending);
t("open project hours still count as paid hours", near(day(r, 3, "2026-12-09").clocked, 8) && near(day(r, 3, "2026-12-09").projectH, 8));

// Shop work: base wage, out of efficiency
t("shop work paid at base wage on the P4P side", near(day(r, 3, "2026-12-08").shopPay, 16.5) && near(day(r, 3, "2026-12-08").p4p, 16.5), day(r, 3, "2026-12-08"));
t("shop work left out of efficiency hours", near(day(r, 3, "2026-12-08").effHours, 8) && near(day(r, 3, "2026-12-08").clocked, 9), day(r, 3, "2026-12-08"));

// No crew clock time: even split, flagged
t("visit with no job time split evenly between people on the clock", near(day(r, 4, "2026-12-10").credit[0].rev, 200) && r.flags.some((f) => f.kind === "even"), day(r, 4, "2026-12-10"));

// Trainer bonus and payroll bonus
t("trainer bonus = $/hr × clocked hours", near(day(r, 4, "2026-12-08").adj.find((a) => a.t === "trainer").value, 16), day(r, 4, "2026-12-08").adj);
t("payroll bonus kept apart from P4P", near(day(r, 4, "2026-12-08").bonus, 50) && near(P(r, 4).totals.bonus, 50));

// Period: higher of P4P or base, bonus on top
const pab = P(r, 3).totals;
t("Pablo's base = hours × $16.50", near(pab.base, pab.hours * 16.5), pab);
t("pay = higher of P4P or base, plus bonuses", near(pab.pay, Math.max(pab.p4p, pab.base) + pab.bonus), pab);
t("salaried people paid base only, not P4P", P(r, 2) === undefined || P(r, 2).totals.p4p === 0);

// Close the project: paid on its last work day, split by hours
evB.status = "CLOSED";
r = computeP4P(base);
t("closed project paid on its last work day", day(r, 3, "2026-12-09").credit.some((c) => c.eventId === 200 && c.isProject), day(r, 3, "2026-12-09").credit);
t("project split by hours: half of 30 × 75 × 28% = 315", near(day(r, 3, "2026-12-09").credit.find((c) => c.eventId === 200).p4p, 315));
t("project no longer pending", !r.pending.length);

// PM bonus on a big job
evB.lineItems[0].budgetedHours = "60"; evB.lineItems[0].quantity = "60";
r = computeP4P({ ...base, pm: { 200: { 3: 100 } } });
t("PM bonus: $1.50 × 60 BH = $90 to the person who ran it", near(day(r, 3, "2026-12-09").credit.find((c) => c.eventId === 200).pm, 90) && day(r, 4, "2026-12-09").credit.find((c) => c.eventId === 200).pm === 0);

// Overtime switch
r = computeP4P({ ...base, settings: { ...settings, otWeek: true, otAfter: 20 } });
const j = P(r, 4).totals;
t("overtime past the weekly limit at 1.5×", near(j.ot, j.hours - 20) && near(j.base, 20 * 15 + (j.hours - 20) * 15 * 1.5), j);

// Forced-on setting
const forced = { ...settings, items: { "Tree Removal": true } };
t("a line can be forced on in settings", lineCounts(evA.lineItems[3], forced).counts === true);

console.log(`\n${ok} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
