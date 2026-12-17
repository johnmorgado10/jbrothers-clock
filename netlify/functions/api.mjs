// The kiosk's server. All /api/* requests land here.
import { getJSON, setJSON } from "../lib/store.mjs";
import {
  randomToken, sha256, hashPin, checkPin, makeAdminSession, verifyAdminSession,
  lockedFor, recordFailure, clearFailures, makeCrewSession, verifyCrewSession,
} from "../lib/security.mjs";
import * as hw from "../lib/homeworks.mjs";
import * as crew from "../lib/crew.mjs";
import { payrollWeek, averages, defaultWeek, addDays, mondayOf, dateKey } from "../lib/payroll.mjs";
import * as p4p from "../lib/p4p.mjs";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const redirect = (url) => new Response(null, { status: 302, headers: { Location: url } });

const getConfig = async () => {
  const c = await getJSON("config", {});
  return { adminPin: null, pins: {}, devices: [], crewAccess: [], ...c };
};
const saveConfig = (c) => setJSON("config", c);

const TRIVIAL = new Set(["0000", "1111", "2222", "3333", "4444", "5555", "6666", "7777", "8888", "9999", "1234", "4321", "1212", "2580", "0852"]);
function newPin(taken) {
  for (;;) {
    const p = String(Math.floor(Math.random() * 10000)).padStart(4, "0");
    if (!TRIVIAL.has(p) && !taken.has(p)) return p;
  }
}

async function addFlag(flag) {
  const flags = await getJSON("flags", []);
  flags.unshift({ id: randomToken(6), at: new Date().toISOString(), ...flag });
  await setJSON("flags", flags.slice(0, 200));
}

// ---------- kiosk (shop tablet + phones) ----------
// The registered shop device can clock in and out. Any other device (a crew member's
// phone opening the same link) can only look someone up by PIN and clock them OUT.

const PHONE_LIMIT = { max: 5, lockMs: 5 * 60_000 };       // per phone/connection
const ALL_PHONES_LIMIT = { max: 25, lockMs: 10 * 60_000 }; // across all phones, in case of guessing

const MSG_SHOP_ONLY = "Clock in at the shop clock. You can only clock out from this page.";
const MSG_SHOP_ONLY_ES = "Ficha entrada en el reloj del taller. Desde aquí solo puedes fichar salida.";

async function kioskDevice(req) {
  const token = req.headers.get("x-device-token");
  if (!token) return null;
  const cfg = await getConfig();
  return cfg.devices.find((d) => d.hash === sha256(token)) || null;
}

function clientKey(req, context) {
  const ip = context?.ip || req.headers.get("x-nf-client-connection-ip") || req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
  return `phone:${sha256(ip).slice(0, 16)}`;
}

async function findByPin(pin, lockKey, isShop) {
  let wait = await lockedFor(lockKey);
  if (!wait && !isShop) wait = await lockedFor("phones:all");
  if (wait) return { error: `Too many wrong PINs. Try again in ${wait} seconds. · Demasiados intentos. Espera ${wait} segundos.`, status: 429 };
  const cfg = await getConfig();
  const hit = Object.entries(cfg.pins).find(([, v]) => v.pin === String(pin));
  if (!hit) {
    if (isShop) await recordFailure(lockKey);
    else {
      await recordFailure(lockKey, PHONE_LIMIT);
      await recordFailure("phones:all", ALL_PHONES_LIMIT);
    }
    return { error: "PIN not recognized. · PIN no reconocido.", status: 401 };
  }
  await clearFailures(lockKey);
  return { userId: Number(hit[0]), name: hit[1].name };
}

// Small log of kiosk punches so payroll knows who answered "No" to lunch.
async function logPunch(entry) {
  const log = await getJSON("punches", []);
  log.push({ at: new Date().toISOString(), ...entry });
  const cutoff = Date.now() - 400 * 86400_000; // keep about 13 months
  await setJSON("punches", log.filter((p) => Date.parse(p.at) > cutoff));
}

const EARLIER_MAX_MS = 3 * 3600_000;
async function badAdminPin(pin) {
  const wait = await lockedFor("admin");
  if (wait) return { error: `Too many tries. Wait ${wait} seconds.`, status: 429 };
  const cfg = await getConfig();
  if (!cfg.adminPin || !checkPin(String(pin || ""), cfg.adminPin)) {
    await recordFailure("admin");
    return { error: "Wrong admin PIN.", status: 401 };
  }
  await clearFailures("admin");
  return null;
}

async function kiosk(req, path, context) {
  const device = await kioskDevice(req);
  const isShop = !!device;
  const lockKey = isShop ? `device:${device.id}` : clientKey(req, context);
  const body = await req.json().catch(() => ({}));

  if (path === "kiosk/check") return json({ ok: true, shop: isShop, label: device?.label });

  // "Started earlier?" at the shop clock: the admin PIN approves moving a clock-in back.
  if (path === "kiosk/admin-check") {
    if (!isShop) return json({ error: "Only on the shop clock." }, 403);
    const bad = await badAdminPin(body.adminPin);
    if (bad) return json({ error: bad.error }, bad.status);
    return json({ ok: true });
  }

  const who = await findByPin(body.pin, lockKey, isShop);
  if (who.error) return json({ error: who.error }, who.status);

  if (path === "kiosk/lookup") {
    let since = await hw.clockedInSince(who.userId);
    if (!since) {
      // On a job in the crew clock counts as clocked in (their shop timer is paused).
      const job = await crew.runningFor(who.userId);
      if (job) since = new Date(job.start).toISOString();
    }
    return json({ name: who.name, clockedIn: !!since, since, canClockIn: isShop });
  }

  if (path === "kiosk/clock") {
    if (body.action === "in") {
      if (!isShop) return json({ error: MSG_SHOP_ONLY, errorEs: MSG_SHOP_ONLY_ES, shopOnly: true }, 403);
      if (await crew.runningFor(who.userId)) return json({ ok: true, name: who.name, action: "in", already: true });
      let earlier = null;
      if (body.startedAt) {
        const bad = await badAdminPin(body.adminPin);
        if (bad) return json({ error: bad.error }, bad.status);
        earlier = Date.parse(body.startedAt);
        const now = Date.now();
        if (!Number.isFinite(earlier) || earlier > now + 60_000) return json({ error: "That time hasn't happened yet." }, 400);
        if (now - earlier > EARLIER_MAX_MS + 60_000) return json({ error: "Up to 3 hours back only." }, 400);
        if (dateKey(earlier) !== dateKey(now)) return json({ error: "Only times from today." }, 400);
      }
      const r = await hw.clockIn(who.userId);
      let movedOk = null;
      if (r && earlier) {
        try { await hw.moveRunningStart(who.userId, new Date(earlier).toISOString()); movedOk = true; }
        catch (err) { movedOk = false; await addFlag({ userId: who.userId, name: who.name, kind: "crew", reason: `Clock-in should start at an earlier time, but Homeworks didn't take it: ${err.message}` }); }
      }
      if (r) await logPunch({ userId: who.userId, action: "in", source: "shop", ...(earlier ? { movedBackTo: new Date(earlier).toISOString(), movedOk } : {}) });
      return json({ ok: true, name: who.name, action: "in", already: !r, at: r ? (movedOk ? new Date(earlier).toISOString() : r.createdAt) : new Date().toISOString(), movedBack: !!movedOk });
    }
    if (body.action === "out") {
      // Still on a job in the crew clock? The job ends at this clock-out.
      let job = null;
      try {
        job = await crew.stopForClockOut(who.userId, Date.now());
      } catch (err) {
        await addFlag({ userId: who.userId, name: who.name, kind: "crew", reason: `Clocked out while on a job, but the job time couldn't be saved: ${err.message}` });
      }
      try { await crew.stopShopForClockOut(who.userId, Date.now()); } catch (err) { console.error(err); }
      const out = await hw.clockOut(who.userId);
      const r = out || (job ? { createdAt: new Date(job.end).toISOString() } : null);
      if (!r) return json({ ok: true, name: who.name, action: "out", already: true });
      let lunch = null;
      if (body.lunch) {
        try {
          lunch = await hw.deductLunch(who.userId, r.createdAt);
        } catch (err) {
          lunch = { ok: false, reason: err.message };
        }
        if (!lunch.ok) await addFlag({ userId: who.userId, name: who.name, kind: "lunch", reason: lunch.reason });
      }
      await logPunch({ userId: who.userId, action: "out", lunch: !!body.lunch, lunchOk: lunch ? !!lunch.ok : null, source: isShop ? "shop" : "phone", clockOutAt: r.createdAt, jobStopped: job?.title });
      return json({ ok: true, name: who.name, action: "out", at: r.createdAt, lunch });
    }
    return json({ error: "Unknown action." }, 400);
  }
  return json({ error: "Not found." }, 404);
}

// ---------- admin ----------

async function admin(req, path) {
  if (path === "admin/status") {
    const cfg = await getConfig();
    return json({ hasAdminPin: !!cfg.adminPin, homeworks: await hw.connectionStatus() });
  }

  if (path === "admin/login") {
    const { pin } = await req.json().catch(() => ({}));
    const wait = await lockedFor("admin");
    if (wait) return json({ error: `Too many tries. Wait ${wait} seconds.` }, 429);
    const cfg = await getConfig();
    if (!cfg.adminPin || !checkPin(pin, cfg.adminPin)) {
      await recordFailure("admin");
      return json({ error: "Wrong admin PIN." }, 401);
    }
    await clearFailures("admin");
    return json({ session: await makeAdminSession() });
  }

  // Everything below needs a signed-in admin.
  const session = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
  if (!(await verifyAdminSession(session))) return json({ error: "Please sign in again.", signedOut: true }, 401);
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const cfg = await getConfig();

  switch (path) {
    case "admin/set-admin-pin": {
      if (!/^\d{4,8}$/.test(String(body.pin))) return json({ error: "Admin PIN must be 4–8 digits." }, 400);
      if (Object.values(cfg.pins).some((p) => p.pin === String(body.pin))) return json({ error: "That PIN belongs to an employee. Pick another." }, 400);
      cfg.adminPin = hashPin(body.pin);
      await saveConfig(cfg);
      return json({ ok: true });
    }

    case "admin/employees": {
      const people = await hw.listEmployees();
      // Keep stored names in sync with Homeworks.
      let changed = false;
      for (const p of people) if (cfg.pins[p.id] && cfg.pins[p.id].name !== p.name) { cfg.pins[p.id].name = p.name; changed = true; }
      if (changed) await saveConfig(cfg);
      return json({ employees: people.map((p) => ({ ...p, pin: cfg.pins[p.id]?.pin || "", crew: cfg.crewAccess.includes(p.id) })) });
    }

    case "admin/set-pin": {
      const id = Number(body.userId);
      const pin = String(body.pin ?? "").trim();
      if (!id) return json({ error: "Missing employee." }, 400);
      if (pin === "") {
        delete cfg.pins[id];
      } else {
        if (!/^\d{4}$/.test(pin)) return json({ error: "PIN must be exactly 4 digits." }, 400);
        const clash = Object.entries(cfg.pins).find(([uid, v]) => v.pin === pin && Number(uid) !== id);
        if (clash) return json({ error: `${clash[1].name} already uses that PIN.` }, 400);
        if (cfg.adminPin && checkPin(pin, cfg.adminPin)) return json({ error: "That's the admin PIN. Pick another." }, 400);
        cfg.pins[id] = { pin, name: body.name || cfg.pins[id]?.name || `User ${id}` };
      }
      await saveConfig(cfg);
      return json({ ok: true });
    }

    case "admin/generate-pins": {
      const people = await hw.listEmployees();
      const taken = new Set(Object.values(cfg.pins).map((p) => p.pin));
      let made = 0;
      for (const p of people) {
        if (p.role === "OWNER" || cfg.pins[p.id]) continue;
        let pin = newPin(taken);
        while (cfg.adminPin && checkPin(pin, cfg.adminPin)) pin = newPin(taken);
        taken.add(pin);
        cfg.pins[p.id] = { pin, name: p.name };
        made++;
      }
      await saveConfig(cfg);
      return json({ ok: true, made });
    }

    case "admin/crew-access": {
      const id = Number(body.userId);
      if (!id) return json({ error: "Missing employee." }, 400);
      const set = new Set(cfg.crewAccess);
      body.on ? set.add(id) : set.delete(id);
      cfg.crewAccess = [...set];
      await saveConfig(cfg);
      return json({ ok: true });
    }

    case "admin/devices":
      return json({ devices: cfg.devices.map(({ id, label, addedAt }) => ({ id, label, addedAt })) });

    case "admin/add-device": {
      const token = randomToken(32);
      const device = { id: randomToken(6), label: String(body.label || "Shop tablet").slice(0, 40), hash: sha256(token), addedAt: new Date().toISOString() };
      cfg.devices.push(device);
      await saveConfig(cfg);
      return json({ ok: true, token, id: device.id });
    }

    case "admin/remove-device":
      cfg.devices = cfg.devices.filter((d) => d.id !== body.id);
      await saveConfig(cfg);
      return json({ ok: true });

    case "admin/payroll": {
      const week = /^\d{4}-\d{2}-\d{2}$/.test(body.week || "") ? body.week : undefined;
      return json(await payrollWeek(week, { hidden: cfg.payrollHidden || [], pins: cfg.pins }));
    }

    case "admin/averages": {
      const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
      const weeks = Math.min(Math.max(Number(body.weeks) || 4, 1), 104);
      const to = ok(body.to) ? body.to : addDays(defaultWeek(), 6);
      const from = ok(body.from) ? body.from : addDays(to, -(weeks * 7) + 1);
      if (from > to) return json({ error: "The start date is after the end date." }, 400);
      if ((Date.parse(to) - Date.parse(from)) / 86400_000 > 731) return json({ error: "Pick a range of 2 years or less." }, 400);
      return json(await averages(from, to, { hidden: cfg.payrollHidden || [] }));
    }

    case "admin/adjust": {
      // Add, change or remove a pay adjustment (amount + reason) for one worker's week.
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.week || "")) return json({ error: "Missing week." }, 400);
      const week = mondayOf(body.week);
      const userId = Number(body.userId);
      if (!userId) return json({ error: "Missing employee." }, 400);
      const key = `${week}:${userId}`;
      const all = await getJSON("adjustments", {});
      const list = all[key] || [];
      if (body.op === "delete") {
        all[key] = list.filter((a) => a.id !== body.id);
      } else {
        const amount = Math.round(Number(body.amount) * 100) / 100;
        const reason = String(body.reason || "").trim().slice(0, 140);
        if (!Number.isFinite(amount) || amount === 0) return json({ error: "Enter an amount other than zero." }, 400);
        if (Math.abs(amount) > 10000) return json({ error: "That amount looks too big. Check it and try again." }, 400);
        if (!reason) return json({ error: "Add a reason so it's clear later." }, 400);
        if (body.op === "update") {
          const a = list.find((x) => x.id === body.id);
          if (!a) return json({ error: "That adjustment wasn't found. Refresh and try again." }, 404);
          Object.assign(a, { amount, reason, updatedAt: new Date().toISOString() });
        } else {
          list.push({ id: randomToken(6), amount, reason, at: new Date().toISOString() });
        }
        all[key] = list;
      }
      if (!all[key].length) delete all[key];
      await setJSON("adjustments", all);
      return json({ ok: true });
    }

    case "admin/payroll-hide": {
      const id = Number(body.userId);
      if (!id) return json({ error: "Missing employee." }, 400);
      const set = new Set(cfg.payrollHidden || []);
      body.hidden ? set.add(id) : set.delete(id);
      cfg.payrollHidden = [...set];
      await saveConfig(cfg);
      return json({ ok: true });
    }

    // ---------- P4P (/p4p) ----------
    case "admin/p4p": {
      const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
      if (!ok(body.from) || !ok(body.to) || body.from > body.to) return json({ error: "Pick a start date before the end date." }, 400);
      if ((Date.parse(body.to) - Date.parse(body.from)) / 86400_000 > 120) return json({ error: "Pick 4 months or less." }, 400);
      return json(await p4p.p4pPeriod(body.from, body.to));
    }

    case "admin/p4p-people":
      return json(await p4p.p4pPeople());

    case "admin/p4p-settings": {
      const { people } = await p4p.p4pPeople();
      if (body.save) return json({ settings: await p4p.saveSettings(body.save, people) });
      return json({ settings: await p4p.getSettings(people) });
    }

    case "admin/p4p-adjust": {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date || "") || !Number(body.userId)) return json({ error: "Missing day or person." }, 400);
      if (body.op !== "delete") {
        const amt = Number(body.amt);
        if (!Number.isFinite(amt) || Math.abs(amt) > 5000) return json({ error: "Enter an amount between -$5,000 and $5,000." }, 400);
        if (body.slip && amt > 0) return json({ error: "A yellow slip takes money off, so make the amount negative." }, 400);
      }
      return json(await p4p.saveAdjustment({ ...body, userId: Number(body.userId) }));
    }

    case "admin/p4p-note":
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date || "") || !Number(body.userId)) return json({ error: "Missing day or person." }, 400);
      return json(await p4p.saveNote({ ...body, userId: Number(body.userId) }));

    case "admin/p4p-pm":
      if (!Number(body.eventId)) return json({ error: "Missing visit." }, 400);
      return json(await p4p.savePm({ eventId: Number(body.eventId), split: body.split }));

    case "admin/flags":
      return json({ flags: await getJSON("flags", []) });

    case "admin/dismiss-flag": {
      const flags = await getJSON("flags", []);
      await setJSON("flags", flags.filter((f) => f.id !== body.id));
      return json({ ok: true });
    }
  }
  return json({ error: "Not found." }, 404);
}

// ---------- crew clock (/crew) ----------
// Only people switched on under Admin > PINs > Crew clock can sign in. They sign in with
// their normal PIN; the phone then stays signed in.

const CREW_LIMIT = { max: 5, lockMs: 5 * 60_000 };
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
const ids = (a) => (Array.isArray(a) ? a.map(Number).filter(Boolean) : []);

async function crewApi(req, path, context) {
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const cfg = await getConfig();

  if (path === "crew/login") {
    const key = "crew:" + clientKey(req, context);
    const wait = await lockedFor(key);
    if (wait) return json({ error: `Too many wrong PINs. Try again in ${wait} seconds.` }, 429);
    const hit = Object.entries(cfg.pins).find(([, v]) => v.pin === String(body.pin || ""));
    if (!hit) {
      await recordFailure(key, CREW_LIMIT);
      return json({ error: "PIN not recognized." }, 401);
    }
    const uid = Number(hit[0]);
    if (!cfg.crewAccess.includes(uid)) return json({ error: `${hit[1].name.split(" ")[0]}, you don't have access to the crew clock.` }, 403);
    await clearFailures(key);
    return json({ session: await makeCrewSession(uid), me: { id: uid, name: hit[1].name } });
  }

  const uid = await verifyCrewSession((req.headers.get("authorization") || "").replace(/^Bearer /, ""));
  if (!uid || !cfg.crewAccess.includes(uid)) return json({ error: "Please sign in again.", signedOut: true }, 401);
  const me = { id: uid, name: cfg.pins[uid]?.name || "" };
  const by = me.name.split(" ")[0];
  const eventId = Number(body.eventId);

  switch (path) {
    case "crew/me":
      return json({ me });

    case "crew/crew": {
      const people = await hw.listEmployees();
      const punches = await getJSON("punches", []);
      return json({ crew: await crew.crewList(people, punches.slice(-300)) });
    }

    case "crew/schedule": {
      if (!isDate(body.date)) return json({ error: "Missing date." }, 400);
      return json({ date: body.date, visits: await crew.schedule(uid, body.date) });
    }

    case "crew/visit": {
      const v = await crew.visit(eventId);
      if (!v.assigned.includes(uid)) return json({ error: "You're not assigned to this visit in Homeworks." }, 403);
      const people = await hw.listEmployees();
      const punches = await getJSON("punches", []);
      return json({ visit: v, crew: await crew.crewList(people, punches.slice(-300)) });
    }

    case "crew/start": {
      const who = ids(body.userIds);
      if (!eventId || !who.length) return json({ error: "Pick at least one person." }, 400);
      return json(await crew.startWork({ eventId, userIds: who, at: body.at, by }));
    }

    case "crew/stop": {
      const who = ids(body.userIds);
      if (!eventId || !who.length) return json({ error: "Pick at least one person." }, 400);
      return json(await crew.stopWork({ eventId, userIds: who, end: body.end, by }));
    }

    case "crew/copy": {
      const who = ids(body.userIds), entryIds = ids(body.entryIds);
      if (!eventId || !who.length || !entryIds.length) return json({ error: "Pick whose time to copy and who gets it." }, 400);
      return json(await crew.copyTime({ eventId, entryIds, userIds: who, by }));
    }

    case "crew/entries": {
      const userId = Number(body.userId);
      if (!eventId || !userId) return json({ error: "Missing visit or person." }, 400);
      const arr = (x) => (Array.isArray(x) ? x.slice(0, 20) : []);
      return json(await crew.editEntries({ eventId, userId, update: arr(body.update), add: arr(body.add), del: arr(body.del), by }));
    }

    case "crew/fix":
      return json(await crew.fixStart({ eventId, userIds: body.userIds ? ids(body.userIds) : [Number(body.userId)], start: body.start }));

    case "crew/labor": {
      const v = await crew.visit(eventId);
      if (!v.labor.length) return json({ error: "This visit has no hourly labor lines to update." }, 400);
      let plan = v.labor;
      if (Array.isArray(body.plan)) {
        // The phone sends the hours it showed (it may have been offline); only labor lines of this visit.
        const allowed = new Map(v.labor.map((p) => [p.lineItemId, p]));
        plan = body.plan.filter((p) => allowed.has(Number(p.lineItemId)) && Number(p.to) >= 0 && Number(p.to) < 10000)
          .map((p) => ({ ...allowed.get(Number(p.lineItemId)), to: Math.round(Number(p.to) * 100) / 100 }));
      }
      if (body.apply) await crew.updateLabor(eventId, plan);
      return json({ ok: true, tracked: v.tracked, plan, applied: !!body.apply });
    }

    case "crew/note": {
      const t = String(body.text || "").trim().slice(0, 2000);
      if (!t) return json({ error: "Write a note first." }, 400);
      await crew.addDispatchNote(eventId, `${t} — ${by}`);
      return json({ ok: true });
    }

    case "crew/visit-note":
      await crew.setVisitNote(eventId, String(body.text || "").slice(0, 5000));
      return json({ ok: true });

    case "crew/prop-note":
      await crew.setPropertyNotes(Number(body.propertyId), String(body.text || "").slice(0, 5000));
      return json({ ok: true });

    case "crew/complete": {
      const running = await crew.getRunning();
      const on = Object.entries(running).filter(([, r]) => r.eventId === eventId).map(([u]) => Number(u));
      if (on.length) await crew.stopWork({ eventId, userIds: on, end: body.at, by });
      await crew.closeEvent(eventId);
      return json({ ok: true, stopped: on });
    }

    case "crew/skip": {
      const reason = String(body.reason || "").trim().slice(0, 500);
      if (!reason) return json({ error: "Add a reason." }, 400);
      await crew.skipEvent(eventId, reason);
      return json({ ok: true });
    }

    case "crew/reopen":
      await crew.reopenEvent(eventId);
      return json({ ok: true });

    case "crew/upsell": {
      const v = await crew.visit(eventId);
      await crew.sendUpsell(eventId, v.customerId, Number(body.upsellId));
      return json({ ok: true });
    }

    case "crew/photo": {
      if (!["before", "after", "event", "prop"].includes(body.kind)) return json({ error: "Unknown photo type." }, 400);
      if (!/^image\/(jpeg|png|heic|webp)$/.test(body.contentType || "")) return json({ error: "Only photos can be added." }, 400);
      return json(await crew.addPhoto({ eventId, propertyId: Number(body.propertyId), kind: body.kind, contentType: body.contentType, data: String(body.data || "") }));
    }

    case "crew/shop":
      return json({ running: await crew.shopRunning() });

    case "crew/shop-start": {
      const who = ids(body.userIds);
      if (!who.length) return json({ error: "Pick at least one person." }, 400);
      return json(await crew.shopStart({ userIds: who, at: body.at, by }));
    }

    case "crew/shop-stop": {
      const who = ids(body.userIds);
      if (!who.length) return json({ error: "Pick at least one person." }, 400);
      return json(await crew.shopStop({ userIds: who, end: body.end, by }));
    }

    case "crew/video-start": {
      if (!["before", "after", "event", "prop"].includes(body.kind)) return json({ error: "Unknown media type." }, 400);
      if (!/^video\/[\w.+-]+$/.test(body.contentType || "")) return json({ error: "Only videos can be added here." }, 400);
      return json(await crew.videoStart({ id: randomToken(12), eventId, propertyId: Number(body.propertyId), kind: body.kind, contentType: body.contentType, size: Number(body.size), userId: uid, by }));
    }

    case "crew/video-chunk":
      return json(await crew.videoChunk({ id: String(body.id || ""), n: Number(body.n), data: body.data, userId: uid }));

    case "crew/video-finish": {
      const meta = await crew.videoReady({ id: String(body.id || ""), userId: uid });
      // The background job puts the pieces together and sends the video to Homeworks.
      const res = await fetch(new URL("/.netlify/functions/video-upload-background", req.url), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: meta.id, token: meta.token }),
      });
      if (!res.ok && res.status !== 202) return json({ error: "Couldn't start the video upload. It will try again." }, 503);
      return json({ ok: true });
    }

    case "crew/photo-remove":
      return json(await crew.removePhoto({ kind: body.kind, mediaId: Number(body.mediaId), ba: Number(body.ba), eventId, propertyId: Number(body.propertyId) }));
  }
  return json({ error: "Not found." }, 404);
}

// ---------- OAuth ----------

async function oauth(req, path, url) {
  if (path === "oauth/start") return redirect(await hw.startAuth(url.origin));
  if (path === "oauth/callback") {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const back = (params) => redirect(`${url.origin}/admin.html#${new URLSearchParams(params)}`);
    if (!code) return back({ error: url.searchParams.get("error_description") || url.searchParams.get("error") || "Homeworks didn't approve the connection." });
    const r = await hw.finishAuth(code, state);
    if (!r.ok) return back({ error: r.error });
    // Logging in to Homeworks as the owner also signs you in to the admin screen.
    return back({ connected: "1", session: await makeAdminSession() });
  }
  return json({ error: "Not found." }, 404);
}

export default async (req, context) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\//, "").replace(/\/$/, "");
  try {
    if (path.startsWith("kiosk/")) return await kiosk(req, path, context);
    if (path.startsWith("admin/")) return await admin(req, path);
    if (path.startsWith("crew/")) return await crewApi(req, path, context);
    if (path.startsWith("oauth/")) return await oauth(req, path, url);
    return json({ error: "Not found." }, 404);
  } catch (err) {
    if (err instanceof hw.NotConnectedError) return json({ error: err.message, notConnected: true }, 503);
    if (err instanceof crew.UserError) return json({ error: err.message }, 400);
    console.error(err);
    return json({ error: err.message || "Something went wrong." }, 500);
  }
};

export const config = { path: "/api/*" };
