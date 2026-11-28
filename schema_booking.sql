-- Meeting bookings + teacher notifications. Safe to run on every start (IF NOT EXISTS).
CREATE TABLE IF NOT EXISTS faculty_token (   -- secret dashboard link per teacher (treat like a password)
  faculty_id INTEGER PRIMARY KEY REFERENCES faculty(faculty_id) ON DELETE CASCADE,
  token      TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS booking (
  booking_id    INTEGER PRIMARY KEY,
  faculty_id    INTEGER NOT NULL REFERENCES faculty(faculty_id) ON DELETE CASCADE,
  slot_date     TEXT NOT NULL,               -- 'YYYY-MM-DD'
  start_time    TEXT NOT NULL,               -- 'HH:MM'
  end_time      TEXT NOT NULL,
  student_name  TEXT NOT NULL,
  student_usn   TEXT,
  student_email TEXT NOT NULL,
  student_phone TEXT,
  purpose       TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CONFIRMED','DECLINED','CANCELLED')),
  teacher_note  TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M','now','+5 hours','30 minutes'))
);
-- One live booking per teacher per start time (overlaps are checked in code too)
CREATE UNIQUE INDEX IF NOT EXISTS uq_booking_slot ON booking(faculty_id, slot_date, start_time) WHERE status IN ('PENDING','CONFIRMED');
CREATE INDEX IF NOT EXISTS idx_booking_faculty ON booking(faculty_id, slot_date);
CREATE TABLE IF NOT EXISTS notification (
  notification_id INTEGER PRIMARY KEY,
  faculty_id INTEGER NOT NULL REFERENCES faculty(faculty_id) ON DELETE CASCADE,
  booking_id INTEGER REFERENCES booking(booking_id) ON DELETE CASCADE,
  message    TEXT NOT NULL,
  is_read    INTEGER NOT NULL DEFAULT 0,
  emailed    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M','now','+5 hours','30 minutes'))
);
