// npm i express better-sqlite3
const fs = require('fs');
const express = require('express');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const { createAvailability, toMin, toHHMM } = require('./availability');
const notify = require('./notify');

const db = new Database('campus.db');
if (!db.prepare("SELECT name FROM sqlite_master WHERE name='faculty'").get()) {
  db.exec(fs.readFileSync('schema.sql', 'utf8'));
  db.exec(fs.readFileSync('seed.sql', 'utf8'));
}
db.exec(fs.readFileSync('schema_booking.sql', 'utf8'));
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const availability = createAvailability(db);
const findSql = db.prepare(fs.readFileSync('find_teacher.sql', 'utf8'));
const istNow = () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' }).slice(0, 16); // 'YYYY-MM-DD HH:MM'

// One place -> one shape. Never invents a location: missing data stays null.
const place = (block, room, floor, mapNode, floorSource) =>
  room == null ? null : { block, room, floor: floor ?? null, floorSource: floor == null ? null : floorSource ?? null, mapNode: mapNode ?? null };

function shape(r) {
  const cabin = place(r.cabin_block, r.cabin_room, r.cabin_floor, r.cabin_map_node, r.cabin_floor_source);
  return {
    id: r.faculty_id, name: r.name, designation: r.designation, mobile: r.mobile, email: r.email,
    status: r.status, currentClass: r.current_class, until: r.until, note: r.note,
    // permanent cabin, always returned for every teacher, kept apart from where they are now
    cabin: cabin ? { assigned: true, ...cabin } : { assigned: false, block: null, room: null, floor: null, floorSource: null, mapNode: null, label: 'Cabin not assigned' },
    // scheduled classroom/lab, declared override location, or the cabin as a *suggestion* when free
    currentLocation: place(r.current_block, r.current_room, r.current_floor, r.current_map_node, r.current_floor_source),
    locationSource: r.location_source,           // 'cabin' | 'class_room_map' | 'availability_override' | null
    locationConfidence: r.location_confidence,   // 'scheduled' | 'declared' | 'assumed' | null  ('assumed' = not confirmed present)
    locationNote: r.location_note,               // why currentLocation is null, e.g. 'Classroom not mapped yet'
  };
}

const app = express();
app.use(express.json());
app.use(express.static('public'));

// GET /api/teachers/find?q=sampada[&at=2026-11-30T11:40][&freeNow=1]   (q omitted = every teacher)
//   freeNow=1 keeps only teachers who are free at that moment, longest remaining free time first.
//   (Teachers with no timetable on record are left out, since we can't prove they're free.)
//   Each result carries an `availability` object: freeNow, freeUntil, remainingMinutes, nextSlots[3], bestTime.
app.get('/api/teachers/find', (req, res) => {
  const q = (req.query.q || '').trim();
  const freeOnly = ['1', 'true'].includes(String(req.query.freeNow || '').toLowerCase());
  const now = req.query.at ? String(req.query.at).replace('T', ' ').slice(0, 16) : istNow();
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(now)) return res.status(400).json({ error: 'Invalid time. Use YYYY-MM-DDTHH:MM' });
  const rows = findSql.all({ q, now });
  if (!rows.length) return res.status(404).json({ error: 'Teacher not found' });

  const avail = availability.forTeachers(rows.map((r) => r.faculty_id), now);
  let results = rows.map((r) => ({ ...shape(r), availability: avail.get(r.faculty_id) }));
  if (freeOnly) {
    // teachers with no timetable on record aren't proven free, so only an explicit AVAILABLE override counts for them
    results = results.filter((t) => t.availability.freeNow && (t.availability.hasTimetable || t.status === 'AVAILABLE'))
                     .sort((a, b) => b.availability.remainingMinutes - a.availability.remainingMinutes || a.name.localeCompare(b.name));
  }
  res.json({ at: now, freeNowOnly: freeOnly, results });
});


// ================= Meeting bookings =================
const LEAD_MIN = 10, STEP_MIN = 15, MAX_ACTIVE = 3, LENGTHS = [15, 30];
const clean = (v, max) => String(v ?? '').trim().slice(0, max);

// Every teacher gets a secret dashboard link. They're written to teacher_links.csv: give each teacher theirs.
{
  const missing = db.prepare('SELECT faculty_id FROM faculty WHERE faculty_id NOT IN (SELECT faculty_id FROM faculty_token)').all();
  const ins = db.prepare('INSERT INTO faculty_token(faculty_id, token) VALUES (?, ?)');
  for (const r of missing) ins.run(r.faculty_id, crypto.randomBytes(24).toString('hex'));
  if (missing.length) {
    const rows = db.prepare('SELECT f.name, f.email, t.token FROM faculty f JOIN faculty_token t USING (faculty_id) ORDER BY f.name').all();
    fs.writeFileSync('teacher_links.csv', 'name,email,dashboard_link\n' +
      rows.map((r) => `"${r.name}","${r.email || ''}",${BASE_URL}/teacher.html#t=${r.token}`).join('\n') + '\n');
    console.log(`Created ${missing.length} teacher dashboard links in teacher_links.csv (keep this file private).`);
  }
}

// Bookable start times: inside real free time (never during classes, leave or breaks), not already booked.
function openSlots(facultyId, now, len, maxDays = 99) {
  const a = availability.forTeachers([facultyId], now, { withWindows: true }).get(facultyId);
  const today = now.slice(0, 10), earliestToday = toMin(now.slice(11, 16)) + LEAD_MIN;
  const busy = db.prepare("SELECT slot_date d, start_time s, end_time e FROM booking WHERE faculty_id = ? AND status IN ('PENDING','CONFIRMED') AND slot_date >= ?").all(facultyId, today);
  const days = new Map();
  for (const w of a.windows) {
    for (const [s, e] of w.segments) {
      for (let t = Math.ceil(toMin(s) / 5) * 5; t + len <= toMin(e); t += STEP_MIN) {
        if (w.date === today && t < earliestToday) continue;
        if (busy.some((x) => x.d === w.date && t < toMin(x.e) && t + len > toMin(x.s))) continue;
        if (!days.has(w.date)) days.set(w.date, { date: w.date, day: w.day, starts: [] });
        days.get(w.date).starts.push({ start: toHHMM(t), end: toHHMM(t + len) });
      }
    }
  }
  return [...days.values()].slice(0, maxDays);
}

// GET /api/teachers/:id/slots?len=15|30    (always uses the real current time, not the "check at" box)
app.get('/api/teachers/:id/slots', (req, res) => {
  const len = LENGTHS.includes(Number(req.query.len)) ? Number(req.query.len) : 15;
  const f = db.prepare('SELECT faculty_id, name FROM faculty WHERE faculty_id = ?').get(req.params.id);
  if (!f) return res.status(404).json({ error: 'Teacher not found' });
  res.json({ teacher: f.name, len, days: openSlots(f.faculty_id, istNow(), len, 5) });
});

// POST /api/bookings {facultyId, date, start, len, studentName, usn?, email, phone?, purpose}
app.post('/api/bookings', (req, res) => {
  const b = req.body || {};
  const len = LENGTHS.includes(Number(b.len)) ? Number(b.len) : 15;
  const name = clean(b.studentName, 80), usn = clean(b.usn, 20).toUpperCase(), email = clean(b.email, 120);
  const phone = clean(b.phone, 20), purpose = clean(b.purpose, 300), date = clean(b.date, 10), start = clean(b.start, 5);
  if (name.length < 2 || purpose.length < 3) return res.status(400).json({ error: 'Enter your name and the reason for the meeting.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (phone && !/^[0-9+\-\s]{7,20}$/.test(phone)) return res.status(400).json({ error: 'Enter a valid phone number or leave it blank.' });
  const f = db.prepare('SELECT faculty_id, name, email FROM faculty WHERE faculty_id = ?').get(Number(b.facultyId));
  if (!f) return res.status(404).json({ error: 'Teacher not found' });

  const now = istNow();
  const open = openSlots(f.faculty_id, now, len).some((d) => d.date === date && d.starts.some((x) => x.start === start));
  if (!open) return res.status(409).json({ error: 'That time was just taken or is no longer free. Please pick another.' });
  const active = db.prepare("SELECT COUNT(*) n FROM booking WHERE student_email = ? AND status IN ('PENDING','CONFIRMED') AND slot_date >= ?").get(email, now.slice(0, 10)).n;
  if (active >= MAX_ACTIVE) return res.status(429).json({ error: `You already have ${MAX_ACTIVE} upcoming requests. Wait for a reply or ask for one to be cancelled.` });

  const end = toHHMM(toMin(start) + len);
  let id;
  try {
    id = db.prepare(`INSERT INTO booking(faculty_id, slot_date, start_time, end_time, student_name, student_usn, student_email, student_phone, purpose)
                     VALUES (?,?,?,?,?,?,?,?,?)`).run(f.faculty_id, date, start, end, name, usn || null, email, phone || null, purpose).lastInsertRowid;
  } catch (e) { return res.status(409).json({ error: 'That time was just taken. Please pick another.' }); }

  const who = `${name}${usn ? ' (' + usn + ')' : ''}`;
  db.prepare('INSERT INTO notification(faculty_id, booking_id, message) VALUES (?,?,?)')
    .run(f.faculty_id, id, `${who} wants to meet on ${date}, ${start} to ${end}: ${purpose}`);
  const link = `${BASE_URL}/teacher.html#t=${db.prepare('SELECT token FROM faculty_token WHERE faculty_id = ?').get(f.faculty_id).token}`;
  notify.send({ to: f.email, subject: `Meeting request from ${name} for ${date} ${start}`,
    text: `${who} has asked to meet you.\n\nWhen: ${date}, ${start} to ${end}\nReason: ${purpose}\nEmail: ${email}${phone ? '\nPhone: ' + phone : ''}\n\nConfirm or decline here: ${link}\n` })
    .then((ok) => ok && db.prepare('UPDATE notification SET emailed = 1 WHERE booking_id = ?').run(id));
  notify.send({ to: email, subject: `Request sent to ${f.name}`,
    text: `Hi ${name},\n\nYour request to meet ${f.name} on ${date}, ${start} to ${end} has been sent. You will get another email when they reply.\n` });
  res.status(201).json({ bookingId: id, status: 'PENDING', date, start, end, teacher: f.name, emailsEnabled: notify.enabled });
});

// ---- Teacher dashboard API: auth is the secret token from their link, sent as the x-teacher-token header ----
function teacherAuth(req, res, next) {
  const token = req.get('x-teacher-token') || '';
  const row = token.length >= 32 && db.prepare('SELECT faculty_id FROM faculty_token WHERE token = ?').get(token);
  if (!row) return res.status(401).json({ error: 'This dashboard link is not valid.' });
  req.fid = row.faculty_id; next();
}
app.get('/api/teacher/me', teacherAuth, (req, res) => {
  const f = db.prepare('SELECT name, designation FROM faculty WHERE faculty_id = ?').get(req.fid);
  res.json({ ...f, emailsEnabled: notify.enabled });
});
app.get('/api/teacher/bookings', teacherAuth, (req, res) => {
  res.json(db.prepare(`SELECT booking_id id, slot_date date, start_time start, end_time end, student_name name, student_usn usn, student_email email,
                              student_phone phone, purpose, status, teacher_note note, created_at createdAt
                       FROM booking WHERE faculty_id = ? AND slot_date >= date(?, '-7 days') ORDER BY slot_date, start_time`).all(req.fid, istNow().slice(0, 10)));
});
app.get('/api/teacher/notifications', teacherAuth, (req, res) => {
  const items = db.prepare('SELECT notification_id id, booking_id bookingId, message, is_read isRead, created_at createdAt FROM notification WHERE faculty_id = ? ORDER BY notification_id DESC LIMIT 30').all(req.fid);
  res.json({ unread: items.filter((i) => !i.isRead).length, items });
});
app.post('/api/teacher/notifications/read', teacherAuth, (req, res) => {
  db.prepare('UPDATE notification SET is_read = 1 WHERE faculty_id = ?').run(req.fid); res.json({ ok: true });
});
app.post('/api/teacher/bookings/:id/respond', teacherAuth, (req, res) => {
  const action = req.body && req.body.action;
  if (!['confirm', 'decline'].includes(action)) return res.status(400).json({ error: 'Action must be confirm or decline.' });
  const bk = db.prepare('SELECT * FROM booking WHERE booking_id = ? AND faculty_id = ?').get(req.params.id, req.fid);
  if (!bk) return res.status(404).json({ error: 'Booking not found' });
  if (bk.status !== 'PENDING') return res.status(409).json({ error: `Already ${bk.status.toLowerCase()}.` });
  const status = action === 'confirm' ? 'CONFIRMED' : 'DECLINED', note = clean(req.body.note, 300);
  db.prepare('UPDATE booking SET status = ?, teacher_note = ? WHERE booking_id = ?').run(status, note || null, bk.booking_id);
  const t = db.prepare('SELECT name FROM faculty WHERE faculty_id = ?').get(req.fid).name;
  notify.send({ to: bk.student_email, subject: `${t} ${status === 'CONFIRMED' ? 'confirmed' : 'declined'} your meeting request`,
    text: `Hi ${bk.student_name},\n\n${t} has ${status === 'CONFIRMED' ? 'confirmed' : 'declined'} your request for ${bk.slot_date}, ${bk.start_time} to ${bk.end_time}.${note ? '\n\nNote from them: ' + note : ''}\n` });
  res.json({ ok: true, status });
});

// Every node id the 3D model must define so each cabin / classroom is reachable. Derived from the DB.
app.get('/api/map-nodes', (_req, res) => {
  res.json(db.prepare(`SELECT map_node_id AS mapNode, block, room_no AS room, floor, kind
                       FROM location WHERE map_node_id IS NOT NULL ORDER BY block, room_no`).all());
});

// GET /api/rooms : every room in the PDF with its floor and the teachers whose cabin it is
app.get('/api/rooms', (_req, res) => {
  const rows = db.prepare(`SELECT l.location_id, l.block, l.room_no, l.floor, l.floor_source, l.map_node_id, f.name
                           FROM location l LEFT JOIN faculty f ON f.cabin_location_id = l.location_id
                           ORDER BY l.block, l.room_no, f.name`).all();
  const rooms = new Map();
  for (const r of rows) {
    if (!rooms.has(r.location_id)) rooms.set(r.location_id, { block: r.block, room: r.room_no, floor: r.floor, floorSource: r.floor_source, mapNode: r.map_node_id, teachers: [] });
    if (r.name) rooms.get(r.location_id).teachers.push(r.name);
  }
  res.json([...rooms.values()]);
});

// POST /api/overrides {facultyId, startAt, endAt, status, locationId?, note?}   (protect with auth in real use!)
app.post('/api/overrides', (req, res) => {
  const { facultyId, startAt, endAt, status, locationId = null, note = null } = req.body;
  const info = db.prepare(`INSERT INTO availability_override(faculty_id,start_at,end_at,status,location_id,note)
                           VALUES (?,?,?,?,?,?)`).run(facultyId, startAt, endAt, status, locationId, note);
  res.status(201).json({ overrideId: info.lastInsertRowid });
});

if (require.main === module) app.listen(3000, () => console.log('Open http://localhost:3000'));
module.exports = { app, shape };
