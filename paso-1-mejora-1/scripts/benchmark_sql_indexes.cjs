'use strict';
// Before/after benchmark for the SQL explorer indexes (records_mag_type, records_mag).
// Usage, from the repository root:  node scripts/benchmark_sql_indexes.cjs
// It loads the three local catalogues into the same SQLite engine the browser uses (sql.js),
// runs each query with the new indexes removed (BEFORE) and present (AFTER), and prints
// the median time and the SQLite query plan as a Markdown table.
const fs=require('node:fs'),path=require('node:path');
const dist=path.join(__dirname,'..','system','dist');
const Q=require(path.join(dist,'sql-explorer.js'));
const initSqlJs=require(path.join(dist,'vendor','sqljs','sql-wasm.js'));

const catalogues={'usgs-na':'usgs-na-2020-2025','nrcan-ca':'nrcan-ca-historical','ssn-mx':'ssn-mx-historical'};
const queries=[
  ['Example "Summarize mww magnitudes"',"SELECT catalogue_id, mag_type, COUNT(*), AVG(mag), MIN(mag), MAX(mag) FROM records WHERE mag_type = 'mww' GROUP BY catalogue_id, mag_type"],
  ['Strong and shallow (mag >= 6, depth < 30 km)','SELECT * FROM records WHERE mag >= 6.0 AND depth_km < 30'],
  ['Join with catalogs (mag >= 6)','SELECT DISTINCT r.event_id, r.mag, c.label FROM records AS r INNER JOIN catalogs AS c ON r.catalogue_id = c.catalogue_id WHERE r.mag >= 6.0'],
];
const NEW_INDEXES=['records_mag_type','records_mag','membership_representative'];

function loadPayload(){
  const all=JSON.parse(fs.readFileSync(path.join(dist,'data','catalogs.json'))).catalogs;
  const records=[];
  for(const [dir,id] of Object.entries(catalogues)){
    const file=JSON.parse(fs.readFileSync(path.join(dist,'data','catalogs',dir,'events.json')));
    const ix=Object.fromEntries(file.fields.map((f,i)=>[f,i]));
    for(const r of file.rows){
      const time=r[ix.time];
      records.push({record_key:id+'~'+r[ix.id],catalogue_id:id,event_id:r[ix.id],time,year:time?Number(String(time).slice(0,4)):null,
        latitude:r[ix.latitude],longitude:r[ix.longitude],mag:r[ix.mag],mag_type:r[ix.magType]||null,depth_km:r[ix.depth],place:r[ix.place]||null});
    }
  }
  return {key:'benchmark',records,catalogs:all.filter(c=>Object.values(catalogues).includes(c.id))};
}
function median(db,sql,runs=25){
  for(let i=0;i<3;i++)db.exec(sql);
  const times=[];
  for(let i=0;i<runs;i++){const t=process.hrtime.bigint();db.exec(sql);times.push(Number(process.hrtime.bigint()-t)/1e6);}
  return times.sort((a,b)=>a-b)[Math.floor(runs/2)];
}
const plan=(db,sql)=>db.exec('EXPLAIN QUERY PLAN '+sql)[0].values.map(v=>v[3]).join('; ');
const rows=(db,sql)=>(db.exec(sql)[0]||{values:[]}).values.length;

(async()=>{
  const SQL=await initSqlJs({wasmBinary:fs.readFileSync(path.join(dist,'vendor','sqljs','sql-wasm.wasm'))});
  const {db,metadata}=await Q.createDatabase(SQL,loadPayload());
  const after=queries.map(([,sql])=>({ms:median(db,sql),plan:plan(db,sql),rows:rows(db,sql)}));
  db.run('PRAGMA query_only=OFF;');
  for(const name of NEW_INDEXES)db.run('DROP INDEX IF EXISTS '+name+';');
  const before=queries.map(([,sql])=>({ms:median(db,sql),plan:plan(db,sql),rows:rows(db,sql)}));
  db.close();
  console.log(`Records: ${metadata.recordCount} · engine: ${metadata.engine} · Node ${process.version}\n`);
  console.log('| Query | Rows | Before (ms) | After (ms) | Speed-up | Plan before | Plan after |');
  console.log('| --- | --- | --- | --- | --- | --- | --- |');
  queries.forEach(([label],i)=>{
    if(before[i].rows!==after[i].rows)throw new Error('Results differ for '+label);
    console.log(`| ${label} | ${after[i].rows} | ${before[i].ms.toFixed(2)} | ${after[i].ms.toFixed(2)} | ${(before[i].ms/after[i].ms).toFixed(0)}x | ${before[i].plan} | ${after[i].plan} |`);
  });
})().catch(e=>{console.error(e);process.exit(1);});
