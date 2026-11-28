"""Builds seed.sql from the RNSIT faculty-room PDF + individual timetable DOCX files."""
import re, sys, difflib, subprocess, docx
from docx.oxml.ns import qn

UP = "/mnt/user-data/uploads/"
PDF = UP + "Faculty_Staff_Room_nos_-_CSE_updated.pdf"
DOCXS = [UP + "Individual_TT_-_Odd_Sem_2026_-27__2___1_.docx",
         UP + "Individual_TT_-_Odd_Sem_2026_-27__3_.docx"]

def q(s):  # SQL string literal
    return "NULL" if s is None else "'" + str(s).replace("'", "''") + "'"

def norm_name(n):
    n = re.sub(r"\b(dr|mr|mrs|ms|prof)\b\.?", "", n.lower())
    return re.sub(r"[^a-z]", "", n)

# ---------- 1. Faculty + rooms from PDF ----------
DESIG = ["Distinguished Professor & Mentor", "Associate Professor & Associate HoD",
         "Professor & Associate HoD", "Professor & HoD", "Associate Professor",
         "Assistant Professor", "Teaching Assistant", "Professor"]
txt = subprocess.run(["pdftotext", "-layout", PDF, "-"], capture_output=True, text=True).stdout
faculty = []
for line in txt.splitlines():
    m = re.match(r"^\s*(\d+)\s+(.+?)\s{2,}(" + "|".join(map(re.escape, DESIG)) + r")\s+(.*)$", line)
    if not m: continue
    sl, name, desig, rest = m.groups()
    rest = rest.strip()
    mob = re.match(r"^(\d[\d ]{8,13}\d)\s+(.*)$", rest)
    mobile = None
    if mob: mobile, rest = mob.group(1).replace(" ", ""), mob.group(2)
    em = re.match(r"^(\S+@\S+)\s+(.*)$", rest)
    email = None
    if em: email, rest = em.group(1).lower(), em.group(2)
    rest = re.sub(r"\s+", " ", rest).strip()
    low = rest.lower()
    if "cyber" in low: block = "Cyber Security Block"
    elif "silver" in low: block = "Silver Jubilee Block"
    else: block = "IT Block"
    nums = re.findall(r"\d+", rest)
    room = nums[-1] if "silver" in low and "lower ground" not in low and "ground floor" not in low and nums else nums[0] if nums else None
    if "ground floor 116" in low: room = "116"
    floor = "Lower Ground" if "lower ground" in low else ("Ground" if "ground floor" in low else None)
    if "silver" in low and "ground" not in low and room == "12": floor = "Lower Ground"
    name = re.sub(r"^(Dr|Mrs|Mr|Ms)\b\s*\.?\s*", lambda m: m.group(1) + ". ", re.sub(r"\s+", " ", name).strip())
    faculty.append(dict(sl=int(sl), name=name, designation=desig,
                        mobile=mobile, email=email, block=block, room=room, floor=floor))
print("faculty parsed:", len(faculty), file=sys.stderr)

# ---------- 2. Periods ----------
PERIODS = [(1,"9:20-10:15","09:20","10:15",0),(2,"10:15-11:10","10:15","11:10",0),
           (3,"11:10-11.30","11:10","11:30",1),(4,"11:30-12:25","11:30","12:25",0),
           (5,"12:25-1:20","12:25","13:20",0),(6,"1:20-2:05","13:20","14:05",1),
           (7,"2:05-3:00","14:05","15:00",0),(8,"3:00-3:55","15:00","15:55",0),
           (9,"3:55-4:50","15:55","16:50",0)]
def period_of(h):
    h = h.replace(".", ":").replace(" ", "").replace("\n", "")
    h = re.sub(r"[^0-9:\-]", "", h)
    for no, lab, *_ in PERIODS:
        if lab.replace(".", ":") == h: return no
    return None

# ---------- 3. Timetables ----------
DAYS = {"monday":1,"tuesday":2,"wednesday":3,"thursday":4,"friday":5}
def cell_text(c): return re.sub(r"\s+", " ", c.text).strip()

def classify(raw):
    t = re.sub(r"\s+", " ", raw.replace("–", "-")).strip()
    sub = sec = batch = None
    typ = "LAB" if re.search(r"\blab\b", t, re.I) else "CLASS"
    if typ == "LAB":
        m = re.match(r"^([A-L][12])\s+(.+?)\s+lab$", t, re.I)
        if m: batch, sub = m.group(1).upper(), m.group(2).strip().upper(); sec = batch[0]
        else:
            m = re.match(r"^(.+?)\s+lab\s*-\s*([A-L])$", t, re.I)
            if m: sub, sec = m.group(1).strip().upper(), m.group(2).upper()
            else: sub = re.sub(r"\s+lab.*$", "", t, flags=re.I).strip().upper()
    else:
        m = re.match(r"^([A-Za-z]+)\s*-\s*([A-L])$", t)
        if m: sub, sec = m.group(1).upper(), m.group(2).upper()
        else: sub = t.upper()
    return typ, sub, sec, batch

teachers = {}     # norm -> dict(name, desig, slots{(day,period):raw})
def walk(path):
    d = docx.Document(path)
    last_name = None
    for el in d.element.body.iterchildren():
        if el.tag == qn("w:p"):
            t = "".join(x.text or "" for x in el.iter(qn("w:t")))
            m = re.search(r"Faculty\s*Name\s*:\s*(.+)", t)
            if m: last_name = re.sub(r"\s+", " ", m.group(1)).strip(" .")
        elif el.tag == qn("w:tbl"):
            tbl = docx.table.Table(el, d)
            hdr = [cell_text(c) for c in tbl.rows[0].cells]
            if not hdr or "Day" not in hdr[0]: continue
            if not last_name: continue
            rec = teachers.setdefault(norm_name(last_name), dict(name=last_name, slots={}))
            pmap = [period_of(h) for h in hdr]
            for row in tbl.rows[1:]:
                cells = [cell_text(c) for c in row.cells]
                day = DAYS.get(cells[0].lower())
                if not day: continue
                for ci, txt_ in enumerate(cells):
                    p = pmap[ci] if ci < len(pmap) else None
                    if p is None or not txt_ or "BREAK" in txt_.upper(): continue
                    rec["slots"].setdefault((day, p), txt_)
            last_name = None
for p in DOCXS: walk(p)
print("timetables parsed:", len(teachers), file=sys.stderr)

# ---------- 4. Match timetable owners to faculty list ----------
fnorm = {norm_name(f["name"]): f for f in faculty}
unmatched = []
for k, rec in teachers.items():
    if k in fnorm: rec["fac"] = fnorm[k]; continue
    best = difflib.get_close_matches(k, fnorm.keys(), n=1, cutoff=0.85)
    if best: rec["fac"] = fnorm[best[0]]; print(f"  fuzzy: {rec['name']!r} -> {fnorm[best[0]]['name']!r}", file=sys.stderr)
    else: unmatched.append(rec["name"])
print("NO FACULTY ROW for timetable of:", unmatched, file=sys.stderr)
no_tt = [f["name"] for f in faculty if f not in [r.get("fac") for r in teachers.values()]]
print(f"faculty without timetable: {len(no_tt)}", file=sys.stderr)

# ---------- 5. Emit SQL ----------
locs = {}
for f in faculty:
    if not f["room"]: continue          # no room in the PDF -> cabin stays NULL ("Cabin not assigned")
    key = (f["block"], f["room"])
    if key not in locs: locs[key] = dict(floor=f["floor"])
    elif f["floor"] and not locs[key]["floor"]: locs[key]["floor"] = f["floor"]
loc_ids = {k: i for i, k in enumerate(sorted(locs, key=lambda k: (k[0], str(k[1]))), 1)}

out = ["-- Generated by generate_seed.py from the RNSIT CSE faculty list + Odd Sem 2026-27 timetables (W.E.F 7/9/2026)\n",
       "BEGIN;\n", "INSERT INTO period(period_no,label,start_time,end_time,is_break) VALUES"]
out.append(",\n".join(f"  ({n},{q(l)},{q(s)},{q(e)},{b})" for n,l,s,e,b in PERIODS) + ";\n")
SLUG = {"IT Block": "it", "Silver Jubilee Block": "sjb", "Cyber Security Block": "cyber"}
def node_id(block, room): return f"{SLUG.get(block, re.sub(r'[^a-z]', '', block.lower()))}-{str(room).lower()}"
# Floor: taken from the PDF when it states one; otherwise inferred from the room number
# (1xx = Ground, 2xx = First, 3xx = Second -- the PDF itself puts Silver Jubilee 116 on the Ground Floor).
# Rooms with no stated floor and no 3-digit number (e.g. "10") stay NULL rather than guessed.
FLOOR_NAMES = {"Ground": "Ground Floor", "Lower Ground": "Lower Ground Floor"}
BY_DIGIT = {"1": "Ground Floor", "2": "First Floor", "3": "Second Floor"}
def floor_of(room, pdf_floor):
    if pdf_floor: return FLOOR_NAMES.get(pdf_floor, pdf_floor), "pdf"
    if re.fullmatch(r"[123]\d\d", str(room)): return BY_DIGIT[str(room)[0]], "derived"
    return None, None
out.append("INSERT INTO location(location_id,block,room_no,floor,floor_source,kind,name,map_node_id) VALUES")
out.append(",\n".join(f"  ({loc_ids[k]},{q(k[0])},{q(k[1])},{q(floor_of(k[1], v['floor'])[0])},{q(floor_of(k[1], v['floor'])[1])},'CABIN',{q(k[0]+' Room '+str(k[1]))},{q(node_id(*k))})"
                      for k, v in sorted(locs.items(), key=lambda kv: loc_ids[kv[0]])) + ";\n")
import json
json.dump([dict(mapNode=node_id(*k), block=k[0], room=k[1], floor=floor_of(k[1], v["floor"])[0])
           for k, v in sorted(locs.items(), key=lambda kv: loc_ids[kv[0]])],
          open("map_nodes_required.json", "w"), indent=2)
out.append("INSERT INTO faculty(faculty_id,name,designation,mobile,email,cabin_location_id) VALUES")
fid = {}
rows = []
for f in sorted(faculty, key=lambda f: f["sl"]):
    fid[f["sl"]] = f["sl"]
    rows.append(f"  ({f['sl']},{q(f['name'])},{q(f['designation'])},{q(f['mobile'])},{q(f['email'])},{loc_ids[(f['block'],f['room'])] if f['room'] else 'NULL'})")
out.append(",\n".join(rows) + ";\n")

slot_rows = []; n = 0
for rec in teachers.values():
    if "fac" not in rec: continue
    for (day, p), raw in sorted(rec["slots"].items()):
        typ, sub, sec, batch = classify(raw)
        cs = ce = None
        if "1 TO 3PM" in raw.upper(): cs, ce = "13:00", "15:00"   # Rachana G, Thu: "I1 - C Lab (1 TO 3PM)"
        slot_rows.append(f"  ({rec['fac']['sl']},{day},{p},{q(typ)},{q(sub)},{q(sec)},{q(batch)},{q(raw)},{q(cs)},{q(ce)})")
out.append("INSERT INTO timetable_slot(faculty_id,day_of_week,period_no,entry_type,subject,section,batch,raw_text,custom_start,custom_end) VALUES")
out.append(",\n".join(slot_rows) + ";\n")
out.append("COMMIT;\n")
open("seed.sql", "w").write("\n".join(out))
print("slots:", len(slot_rows), "locations:", len(locs), file=sys.stderr)
open("report.txt", "w").write("NO FACULTY ROW: %s\nNO TIMETABLE: %s\n" % (unmatched, no_tt))
