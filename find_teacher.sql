-- find_teacher.sql
-- Params:  :q    teacher name or part of it (case-insensitive)
--          :now  local timestamp 'YYYY-MM-DD HH:MM' (use IST)
-- Returns one row per matching teacher: status + where to navigate.
--
-- Pipeline: 1 faculty lookup -> 2 timetable slot now -> 3 active override -> 4 expected location -> 5 status + destination
WITH RECURSIVE
params AS (
  SELECT :now AS now_ts,
         substr(:now, 12, 5)                    AS now_time,
         CAST(strftime('%w', :now) AS INTEGER)  AS dow          -- 0=Sun, 1=Mon ... 6=Sat
),
-- 1. Faculty
f AS (
  SELECT * FROM faculty WHERE name LIKE '%' || :q || '%' COLLATE NOCASE
),
-- 2. Timetable slot covering "now" (custom times win over the period's times); one row per teacher
slot AS (
  SELECT * FROM (
    SELECT t.*, COALESCE(t.custom_start, p.start_time) AS s_start, COALESCE(t.custom_end, p.end_time) AS s_end,
           ROW_NUMBER() OVER (PARTITION BY t.faculty_id ORDER BY t.slot_id) AS rn
    FROM timetable_slot t
    JOIN period p ON p.period_no = t.period_no
    JOIN params   ON t.day_of_week = params.dow
    WHERE params.now_time >= COALESCE(t.custom_start, p.start_time)
      AND params.now_time <  COALESCE(t.custom_end,   p.end_time)
  ) WHERE rn = 1
),
-- multi-period labs: follow the run of consecutive periods with identical text to get the real end time
run AS (
  SELECT faculty_id, period_no, raw_text, s_end FROM slot
  UNION ALL
  SELECT t.faculty_id, t.period_no, t.raw_text, COALESCE(t.custom_end, p.end_time)
  FROM run r
  JOIN timetable_slot t ON t.faculty_id = r.faculty_id AND t.period_no = r.period_no + 1
                       AND t.raw_text = r.raw_text AND t.day_of_week = (SELECT dow FROM params)
  JOIN period p ON p.period_no = t.period_no
),
slot_until AS (SELECT faculty_id, MAX(s_end) AS s_end FROM run GROUP BY faculty_id),
brk AS (   -- tea/lunch break running now
  SELECT p.* FROM period p, params WHERE p.is_break = 1 AND params.now_time >= p.start_time AND params.now_time < p.end_time
),
in_college_hours AS (
  SELECT 1 AS ok FROM params WHERE dow BETWEEN 1 AND 5 AND now_time >= '09:20' AND now_time < '16:50'
),
-- 3. Latest active override per teacher (newest created wins)
ov AS (
  SELECT o.* FROM availability_override o, params
  WHERE params.now_ts >= o.start_at AND params.now_ts < o.end_at
    AND o.override_id = (SELECT o2.override_id FROM availability_override o2
                         WHERE o2.faculty_id = o.faculty_id AND params.now_ts >= o2.start_at AND params.now_ts < o2.end_at
                         ORDER BY o2.created_at DESC, o2.override_id DESC LIMIT 1)
),
-- 4. Where the class/lab is held (most specific mapping wins); NULL if not mapped yet
slot_loc AS (
  SELECT s.faculty_id,
         (SELECT m.location_id FROM class_room_map m
           WHERE m.entry_type = s.entry_type AND m.subject = s.subject
             AND (m.section IS NULL OR m.section = s.section)
             AND (m.batch   IS NULL OR m.batch   = s.batch)
           ORDER BY (m.batch IS NOT NULL) DESC, (m.section IS NOT NULL) DESC LIMIT 1) AS location_id
  FROM slot s
),
-- 5a. Status (override > class > break > free > off hours)
decided AS (
  SELECT f.faculty_id, f.name, f.designation, f.mobile, f.email, f.cabin_location_id,
         ov.override_id, ov.status AS ov_status, ov.location_id AS ov_loc, ov.note, ov.end_at,
         slot.raw_text AS slot_text, slot.slot_id, su.s_end AS slot_end, sl.location_id AS class_loc,
    CASE
      WHEN ov.status IN ('ON_LEAVE','IN_MEETING','AVAILABLE')       THEN ov.status
      WHEN slot.slot_id IS NOT NULL AND COALESCE(ov.status,'') <> 'CLASS_CANCELLED' THEN 'IN_CLASS'
      WHEN (SELECT ok FROM in_college_hours) IS NULL                THEN 'OFF_HOURS'
      WHEN brk.period_no IS NOT NULL                                THEN 'ON_BREAK'
      ELSE 'FREE'
    END AS status
  FROM f
  LEFT JOIN ov          ON ov.faculty_id   = f.faculty_id
  LEFT JOIN slot        ON slot.faculty_id = f.faculty_id
  LEFT JOIN slot_loc sl ON sl.faculty_id   = f.faculty_id
  LEFT JOIN slot_until su ON su.faculty_id = f.faculty_id
  LEFT JOIN brk         ON 1 = 1
),
-- 5b. Current location. The cabin is only ever a SUGGESTION (FREE / ON_BREAK), never a confirmed position.
--     Nothing is guessed: unmapped class rooms, unspecified meeting rooms and missing cabins stay NULL.
placed AS (
  SELECT d.*,
    CASE d.status
      WHEN 'ON_LEAVE'   THEN NULL
      WHEN 'OFF_HOURS'  THEN NULL
      WHEN 'IN_MEETING' THEN d.ov_loc
      WHEN 'AVAILABLE'  THEN COALESCE(d.ov_loc, d.cabin_location_id)
      WHEN 'IN_CLASS'   THEN d.class_loc
      ELSE d.cabin_location_id
    END AS current_location_id,
    CASE d.status
      WHEN 'ON_LEAVE'   THEN NULL
      WHEN 'OFF_HOURS'  THEN NULL
      WHEN 'IN_MEETING' THEN CASE WHEN d.ov_loc IS NOT NULL THEN 'availability_override' END
      WHEN 'AVAILABLE'  THEN CASE WHEN d.ov_loc IS NOT NULL THEN 'availability_override'
                                  WHEN d.cabin_location_id IS NOT NULL THEN 'cabin' END
      WHEN 'IN_CLASS'   THEN CASE WHEN d.class_loc IS NOT NULL THEN 'class_room_map' END
      ELSE CASE WHEN d.cabin_location_id IS NOT NULL THEN 'cabin' END
    END AS location_source
  FROM decided d
)
SELECT p.faculty_id, p.name, p.designation, p.mobile, p.email, p.status,
       CASE WHEN p.status = 'IN_CLASS' THEN p.slot_text END AS current_class,
       CASE WHEN p.override_id IS NOT NULL AND p.ov_status <> 'CLASS_CANCELLED' THEN p.end_at
            WHEN p.status = 'IN_CLASS' THEN p.slot_end END AS until,
       p.note,
       -- permanent cabin (separate from where they are now)
       cl.location_id AS cabin_location_id, cl.block AS cabin_block, cl.room_no AS cabin_room,
       cl.floor AS cabin_floor, cl.floor_source AS cabin_floor_source, cl.map_node_id AS cabin_map_node,
       -- current / suggested location
       dl.location_id AS current_location_id, dl.block AS current_block, dl.room_no AS current_room,
       dl.floor AS current_floor, dl.floor_source AS current_floor_source, dl.map_node_id AS current_map_node,
       p.location_source,
       CASE p.location_source WHEN 'class_room_map' THEN 'scheduled'
                              WHEN 'availability_override' THEN 'declared'
                              WHEN 'cabin' THEN 'assumed' END AS location_confidence,
       CASE WHEN p.current_location_id IS NOT NULL THEN NULL
            WHEN p.status = 'ON_LEAVE'   THEN 'Not on campus'
            WHEN p.status = 'OFF_HOURS'  THEN 'Outside college hours'
            WHEN p.status = 'IN_CLASS'   THEN 'Classroom not mapped yet'
            WHEN p.status = 'IN_MEETING' THEN 'Meeting location not specified'
            ELSE 'Cabin not assigned' END AS location_note
FROM placed p
LEFT JOIN location dl ON dl.location_id = p.current_location_id
LEFT JOIN location cl ON cl.location_id = p.cabin_location_id
ORDER BY p.name;
