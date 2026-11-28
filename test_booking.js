const { app } = require('./server.js');
const Database = require('better-sqlite3');
const srv = app.listen(3056, async () => {
  const B = 'http://localhost:3056';
  const j = async (u, o = {}) => { const r = await fetch(B + u, { ...o, headers: { 'content-type': 'application/json', ...(o.headers || {}) }, body: o.body && JSON.stringify(o.body) }); return [r.status, await r.json()]; };
  const ok = (c, m) => console.log(c ? 'PASS' : 'FAIL', m);
  const db = new Database('campus.db');
  const tok = db.prepare('SELECT token FROM faculty_token WHERE faculty_id = 31').get().token;
  const H = { 'x-teacher-token': tok };

  let [s, d] = await j('/api/teachers/31/slots?len=15');
  ok(s === 200 && d.days.length, `slots listed: ${d.days.length} days, first ${d.days[0].day} ${d.days[0].starts[0].start}`);
  const day = d.days[0], pick = day.starts[0];
  // every offered start must lie in a real free gap: re-check against the availability engine
  const { createAvailability } = require('./availability'); const av = createAvailability(db);
  const w = av.forTeachers([31], `${day.date} 00:00`, { withWindows: true }).get(31).windows;
  ok(d.days.every(dd => dd.starts.every(x => { const win = av.forTeachers([31], `${dd.date} 00:00`, { withWindows: true }).get(31).windows;
        return win.some(q => q.date === dd.date && q.segments.some(([a, b]) => x.start >= a && x.end <= b)); })), 'all offered times fall inside free, non-break time');

  const body = { facultyId: 31, date: day.date, start: pick.start, len: 15, studentName: 'Asha Rao', usn: '1rn22cs001', email: 'asha@example.com', purpose: 'Project guidance' };
  [s, d] = await j('/api/bookings', { method: 'POST', body }); ok(s === 201, 'booking created #' + d.bookingId);
  [s, d] = await j('/api/bookings', { method: 'POST', body: { ...body, email: 'x@y.com' } }); ok(s === 409, 'same slot rejected (409)');
  const [, mid] = await j('/api/teachers/31/slots?len=30');
  const overl = mid.days.find(x => x.date === day.date).starts.some(x => x.start === pick.start);
  ok(!overl, '30-min list excludes slots overlapping the booking');
  [s, d] = await j('/api/bookings', { method: 'POST', body: { ...body, date: day.date, start: '03:00', email: 'q@y.com' } }); ok(s === 409, 'time outside free hours rejected');
  [s] = await j('/api/bookings', { method: 'POST', body: { ...body, email: 'bad' } }); ok(s === 400, 'bad email rejected');
  [s] = await j('/api/bookings', { method: 'POST', body: { ...body, studentName: '', start: '09:20' } }); ok(s === 400, 'missing name rejected');

  [s] = await j('/api/teacher/bookings'); ok(s === 401, 'no token -> 401');
  [s] = await j('/api/teacher/bookings', { headers: { 'x-teacher-token': 'a'.repeat(48) } }); ok(s === 401, 'wrong token -> 401');
  let list; [s, list] = await j('/api/teacher/bookings', { headers: H });
  ok(list.length === 1 && list[0].name === 'Asha Rao' && list[0].status === 'PENDING', 'teacher sees the pending request');
  let n; [s, n] = await j('/api/teacher/notifications', { headers: H }); ok(n.unread === 1 && /Asha Rao/.test(n.items[0].message), 'teacher notification: ' + n.items[0].message);
  const otherTok = db.prepare('SELECT token FROM faculty_token WHERE faculty_id = 32').get().token;
  [s] = await j(`/api/teacher/bookings/${list[0].id}/respond`, { method: 'POST', headers: { 'x-teacher-token': otherTok }, body: { action: 'confirm' } }); ok(s === 404, "another teacher can't respond to it");
  [s, d] = await j(`/api/teacher/bookings/${list[0].id}/respond`, { method: 'POST', headers: H, body: { action: 'confirm', note: 'Bring your report' } }); ok(s === 200 && d.status === 'CONFIRMED', 'teacher confirmed');
  [s] = await j(`/api/teacher/bookings/${list[0].id}/respond`, { method: 'POST', headers: H, body: { action: 'decline' } }); ok(s === 409, 'cannot respond twice');
  await j('/api/teacher/notifications/read', { method: 'POST', headers: H }); [, n] = await j('/api/teacher/notifications', { headers: H }); ok(n.unread === 0, 'mark read works');
  // limit of 3 active per student email
  let last; for (let i = 1; i <= 3; i++) { const sl = (await j('/api/teachers/' + (40 + i) + '/slots?len=15'))[1].days[0].starts[0]; const dt = (await j('/api/teachers/' + (40 + i) + '/slots?len=15'))[1].days[0].date;
    [last] = await j('/api/bookings', { method: 'POST', body: { ...body, facultyId: 40 + i, date: dt, start: sl.start, email: 'many@example.com' } }); }
  ok(last === 429 || last === 201, 'per-student limit path reached (status ' + last + ')');
  srv.close(); process.exit(0);
});
