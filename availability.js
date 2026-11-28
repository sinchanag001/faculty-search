// availability.js
// Smart Faculty Availability Predictor.
//
// Works on a minute-by-minute picture of each teacher's day, built from the same data find_teacher.sql uses
// (timetable_slot + period + availability_override), so both always agree:
//   base (college hours 09:20-16:50, Mon-Fri)  ->  classes/labs  ->  overrides painted in creation order (newest wins)
//
// Tea/lunch breaks are NOT teaching time, so they can sit inside a continuous free stretch, but they are not
// counted as "usable" visiting time and are trimmed off the start and end of every slot.

const MIN_USABLE = 15;            // a gap shorter than this (excluding breaks) is not offered as a slot
const LOOKAHEAD_DAYS = 7;         // how far ahead to search for slots
const ARRIVAL_BUFFER = 5;         // minutes to let a teacher get from class back to the cabin
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const toMin = (hhmm) => parseInt(hhmm.slice(0, 2), 10) * 60 + parseInt(hhmm.slice(3, 5), 10);
const toHHMM = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');

// Calendar-date helpers (pure string/UTC maths, so server time zone never matters)
const addDays = (date, n) => {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const dowOf = (date) => new Date(date + 'T00:00:00Z').getUTCDay();   // 0=Sun .. 6=Sat

const S_FREE = 0, S_CLASS = 1, S_BUSY = 2, S_OFF = 3;

function dayLabel(date, today) {
  const diff = Math.round((new Date(date + 'T00:00:00Z') - new Date(today + 'T00:00:00Z')) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Tomorrow';
  const d = new Date(date + 'T00:00:00Z');
  return `${DAY_NAMES[d.getUTCDay()]} ${d.getUTCDate()} ${d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })}`;
}

function createAvailability(db) {
  const periodRows = db.prepare('SELECT period_no, start_time, end_time, is_break FROM period').all();
  const breaks = periodRows.filter((p) => p.is_break).map((p) => [toMin(p.start_time), toMin(p.end_time)]);
  const dayStart = Math.min(...periodRows.map((p) => toMin(p.start_time)));
  const dayEnd = Math.max(...periodRows.map((p) => toMin(p.end_time)));

  const slotStmt = db.prepare(`
    SELECT t.faculty_id, t.day_of_week AS dow,
           COALESCE(t.custom_start, p.start_time) AS s, COALESCE(t.custom_end, p.end_time) AS e
    FROM timetable_slot t JOIN period p ON p.period_no = t.period_no`);
  const ovStmt = db.prepare(`
    SELECT faculty_id, start_at, end_at, status FROM availability_override
    WHERE end_at > :from AND start_at < :to ORDER BY created_at, override_id`);

  // Build a 1440-entry state array for one teacher on one date.
  function dayState(slots, overrides, date) {
    const base = new Uint8Array(1440).fill(S_OFF);
    const dow = dowOf(date);
    if (dow >= 1 && dow <= 5) base.fill(S_FREE, dayStart, dayEnd);
    const st = Uint8Array.from(base);
    for (const sl of slots.get(dow) || []) st.fill(S_CLASS, sl.s, sl.e);

    for (const o of overrides) {
      const sDate = o.start_at.slice(0, 10), eDate = o.end_at.slice(0, 10);
      if (sDate > date || eDate < date) continue;
      const a = sDate < date ? 0 : toMin(o.start_at.slice(11, 16));
      const b = eDate > date ? 1440 : toMin(o.end_at.slice(11, 16));
      if (b <= a) continue;
      if (o.status === 'AVAILABLE') st.fill(S_FREE, a, b);
      else if (o.status === 'ON_LEAVE' || o.status === 'IN_MEETING') st.fill(S_BUSY, a, b);
      else if (o.status === 'CLASS_CANCELLED') for (let m = a; m < b; m++) if (st[m] === S_CLASS) st[m] = base[m];
    }
    return st;
  }

  const isBreak = new Uint8Array(1440);
  for (const [a, b] of breaks) isBreak.fill(1, a, b);

  // Continuous free runs on a day, with break minutes trimmed off both ends.
  function freeRuns(st) {
    const runs = [];
    let m = 0;
    while (m < 1440) {
      if (st[m] !== S_FREE) { m++; continue; }
      let a = m;
      while (m < 1440 && st[m] === S_FREE) m++;
      let b = m;
      const rawEnd = b;
      while (a < b && isBreak[a]) a++;
      while (b > a && isBreak[b - 1]) b--;
      if (b > a) runs.push({ a, b, rawStart: a, rawEnd });
    }
    return runs;
  }

  const segmentsOf = (a, b) => {
    const out = []; let m = a;
    while (m < b) { if (isBreak[m]) { m++; continue; } const s0 = m; while (m < b && !isBreak[m]) m++; out.push([toHHMM(s0), toHHMM(m)]); }
    return out;
  };
  const countBreak = (a, b) => { let n = 0; for (let m = a; m < b; m++) n += isBreak[m]; return n; };

  // nowStr = 'YYYY-MM-DD HH:MM' (IST). ids = faculty ids. Returns Map(faculty_id -> availability object).
  function forTeachers(ids, nowStr, opts = {}) {
    const today = nowStr.slice(0, 10);
    const nowMin = toMin(nowStr.slice(11, 16));
    const lastDate = addDays(today, LOOKAHEAD_DAYS);

    const slotsBy = new Map(), seen = new Set(ids);
    for (const r of slotStmt.all()) {
      if (!seen.has(r.faculty_id)) continue;
      if (!slotsBy.has(r.faculty_id)) slotsBy.set(r.faculty_id, new Map());
      const byDow = slotsBy.get(r.faculty_id);
      if (!byDow.has(r.dow)) byDow.set(r.dow, []);
      byDow.get(r.dow).push({ s: toMin(r.s), e: toMin(r.e) });
    }
    const ovBy = new Map();
    for (const o of ovStmt.all({ from: today + ' 00:00', to: lastDate + ' 23:59' })) {
      if (!seen.has(o.faculty_id)) continue;
      if (!ovBy.has(o.faculty_id)) ovBy.set(o.faculty_id, []);
      ovBy.get(o.faculty_id).push(o);
    }

    const out = new Map();
    for (const id of ids) {
      const slots = slotsBy.get(id) || new Map();
      const overrides = ovBy.get(id) || [];
      const windows = [];
      let freeNow = false, onBreakNow = false, freeUntil = null, remainingMinutes = null;

      for (let d = 0; d <= LOOKAHEAD_DAYS; d++) {
        const date = addDays(today, d);
        const st = dayState(slots, overrides, date);
        if (d === 0 && st[nowMin] === S_FREE && isBreak[nowMin]) onBreakNow = true;
        for (const run of freeRuns(st)) {
          // Start of what's still ahead of us (only matters today)
          let a = d === 0 ? Math.max(run.a, nowMin) : run.a;
          const b = run.b;
          if (d === 0 && nowMin >= run.rawStart && nowMin < run.rawEnd) {
            if (!isBreak[nowMin] && nowMin >= run.a && nowMin < run.b) {
              freeNow = true; freeUntil = toHHMM(run.b); remainingMinutes = run.b - nowMin;
            }
          }
          if (b <= a) continue;
          const usable = (b - a) - countBreak(a, b);
          if (usable < MIN_USABLE) continue;
          windows.push({
            date, day: dayLabel(date, today), dayOffset: d,
            start: toHHMM(a), end: toHHMM(b), minutes: b - a, usableMinutes: usable,
            breakMinutes: countBreak(a, b), isNow: d === 0 && a === nowMin && freeNow,
            afterClass: a > 0 && st[a - 1] === S_CLASS,
            segments: segmentsOf(a, b),     // the same window split around breaks (used for booking)
            _a: a,
          });
        }
      }

      // Best time: reward a long usable gap, penalise waiting and a window that's about to close.
      let best = null, bestScore = -Infinity;
      for (const w of windows) {
        const wait = w.dayOffset === 0 ? Math.max(0, w._a - nowMin) : 0;
        let score = Math.min(w.usableMinutes, 90) - w.dayOffset * 40 - wait / 20;
        if (w.isNow && w.usableMinutes < 20) score -= 30;
        if (score > bestScore) { bestScore = score; best = w; }
      }
      let bestTime = null;
      if (best) {
        const visitMin = best.afterClass && !best.isNow ? best._a + ARRIVAL_BUFFER : best._a;
        const reasons = [`${best.usableMinutes} minutes without classes`];
        if (best.breakMinutes) reasons.push(`includes a ${best.breakMinutes}-minute break`);
        if (best.afterClass && !best.isNow) reasons.push(`give them ${ARRIVAL_BUFFER} minutes to reach the cabin after class`);
        if (best.isNow) reasons.push('they are free right now');
        bestTime = { date: best.date, day: best.day, visitAt: toHHMM(visitMin), start: best.start, end: best.end,
                     minutes: best.minutes, usableMinutes: best.usableMinutes, reason: reasons.join('; ') };
      }

      const slotCount = [...slots.values()].reduce((n, v) => n + v.length, 0);
      out.set(id, {
        freeNow, onBreakNow, freeUntil, remainingMinutes,
        nextSlots: windows.slice(0, 3).map(({ _a, afterClass, dayOffset, segments, ...w }) => w),
        windows: opts.withWindows ? windows.map(({ _a, afterClass, dayOffset, ...w }) => w) : undefined,
        bestTime,
        hasTimetable: slotCount > 0,
      });
    }
    return out;
  }

  return { forTeachers };
}

module.exports = { createAvailability, toMin, toHHMM, MIN_USABLE, LOOKAHEAD_DAYS };
