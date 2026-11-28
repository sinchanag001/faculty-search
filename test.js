const fs=require('fs'),Database=require('better-sqlite3');
const {createAvailability}=require('./availability');
const db=new Database(':memory:');db.exec(fs.readFileSync('schema.sql','utf8'));db.exec(fs.readFileSync('seed.sql','utf8'));
const find=db.prepare(fs.readFileSync('find_teacher.sql','utf8'));const av=createAvailability(db);
const ids=db.prepare('select faculty_id from faculty').all().map(r=>r.faculty_id);
// 1) consistency across the week, every 10 minutes
let n=0,bad=0;
for(const day of ['2026-11-30','2026-12-01','2026-12-02','2026-12-03','2026-12-04','2026-12-05']){
 for(let m=8*60;m<18*60;m+=10){
  const now=`${day} ${String(m/60|0).padStart(2,'0')}:${String(m%60).padStart(2,'0')}`;
  const a=av.forTeachers(ids,now);
  for(const r of find.all({q:'',now})){
   const x=a.get(r.faculty_id);const sqlFree=['FREE','AVAILABLE'].includes(r.status);n++;
   if(x.freeNow!==sqlFree||(r.status==='ON_BREAK')!==x.onBreakNow){bad++;if(bad<6)console.log('MISMATCH',now,r.name,r.status,x)}
  }}}
console.log('checked',n,'mismatches',bad);
// 2) sample
const now='2026-11-30 10:20';const a=av.forTeachers(ids,now);
const r=find.all({q:'',now}).find(r=>r.status==='FREE');
console.log(r.name,JSON.stringify(a.get(r.faculty_id),null,1));
// 3) overrides
const fid=r.faculty_id;
db.prepare("insert into availability_override(faculty_id,start_at,end_at,status,note) values (?,?,?,?,?)").run(fid,'2026-11-30 09:00','2026-12-01 18:00','ON_LEAVE','test');
console.log('on leave ->',JSON.stringify(av.forTeachers([fid],now).get(fid).nextSlots[0]), av.forTeachers([fid],now).get(fid).freeNow);
