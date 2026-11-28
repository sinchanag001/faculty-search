-- RNSIT CSE teacher-finder schema (SQLite; portable to PostgreSQL/MySQL with minor type changes)
PRAGMA foreign_keys = ON;

-- Every place a teacher can be: cabins, classrooms, labs. map_node_id links to your campus navigation graph.
CREATE TABLE location (
  location_id INTEGER PRIMARY KEY,
  block       TEXT NOT NULL,                 -- 'IT Block', 'Silver Jubilee Block', 'Cyber Security Block'
  room_no     TEXT NOT NULL,
  floor       TEXT,
  floor_source TEXT CHECK (floor_source IN ('pdf','derived','manual')),  -- where the floor came from; NULL = unknown
  kind        TEXT NOT NULL DEFAULT 'CABIN' CHECK (kind IN ('CABIN','CLASSROOM','LAB','OTHER')),
  name        TEXT NOT NULL,
  map_node_id TEXT,                          -- node id in your indoor/outdoor routing graph (fill in later)
  UNIQUE (block, room_no)
);

CREATE TABLE faculty (
  faculty_id        INTEGER PRIMARY KEY,
  name              TEXT NOT NULL UNIQUE,
  designation       TEXT NOT NULL,
  mobile            TEXT,
  email             TEXT,
  cabin_location_id INTEGER REFERENCES location(location_id)   -- NULL = cabin not assigned
);
CREATE INDEX idx_faculty_name ON faculty(name COLLATE NOCASE);

-- The college day. Breaks are rows with is_break = 1. Times are 24h 'HH:MM'.
CREATE TABLE period (
  period_no  INTEGER PRIMARY KEY,
  label      TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time   TEXT NOT NULL,
  is_break   INTEGER NOT NULL DEFAULT 0
);

-- One row per (faculty, day, period) that has a class/lab. Empty periods have no row = free.
CREATE TABLE timetable_slot (
  slot_id      INTEGER PRIMARY KEY,
  faculty_id   INTEGER NOT NULL REFERENCES faculty(faculty_id) ON DELETE CASCADE,
  day_of_week  INTEGER NOT NULL CHECK (day_of_week BETWEEN 1 AND 5),   -- 1=Mon .. 5=Fri (matches strftime('%w'))
  period_no    INTEGER NOT NULL REFERENCES period(period_no),
  entry_type   TEXT NOT NULL CHECK (entry_type IN ('CLASS','LAB')),
  subject      TEXT,                          -- e.g. 'IOT', 'DS', 'CN', 'TOC'
  section      TEXT,                          -- 'A'..'L'
  batch        TEXT,                          -- lab batch, e.g. 'A1'
  raw_text     TEXT NOT NULL,                 -- original cell text, never lose it
  custom_start TEXT,                          -- only when a cell overrides the period times
  custom_end   TEXT,
  UNIQUE (faculty_id, day_of_week, period_no)
);
CREATE INDEX idx_slot_lookup ON timetable_slot(faculty_id, day_of_week);

-- Where a class/lab actually happens. The timetable files only give subject+section, not rooms,
-- so you fill this in. Most specific row wins: (subject, section, batch) > (subject, section) > (subject).
CREATE TABLE class_room_map (
  map_id      INTEGER PRIMARY KEY,
  entry_type  TEXT NOT NULL CHECK (entry_type IN ('CLASS','LAB')),
  subject     TEXT NOT NULL,
  section     TEXT,
  batch       TEXT,
  location_id INTEGER NOT NULL REFERENCES location(location_id),
  UNIQUE (entry_type, subject, section, batch)
);

-- Manual exceptions: leave, meeting, cancelled class, "I'm in the lab today".
CREATE TABLE availability_override (
  override_id INTEGER PRIMARY KEY,
  faculty_id  INTEGER NOT NULL REFERENCES faculty(faculty_id) ON DELETE CASCADE,
  start_at    TEXT NOT NULL,                  -- 'YYYY-MM-DD HH:MM' local time (IST)
  end_at      TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('ON_LEAVE','IN_MEETING','AVAILABLE','CLASS_CANCELLED')),
  location_id INTEGER REFERENCES location(location_id),   -- where they are, if not their cabin
  note        TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M','now','+5 hours','30 minutes')),
  CHECK (end_at > start_at)
);
CREATE INDEX idx_override_lookup ON availability_override(faculty_id, start_at, end_at);
