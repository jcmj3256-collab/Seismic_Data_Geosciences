'use strict';
// Dedicated, disposable worker: SQL never changes the map's verified arrays.
importScripts('sql-explorer.js','vendor/sqljs/sql-wasm.js');
let engine=null,database=null,metadata=null;
const WASM_HASH='0734155c83e493983d1f2ff5b09a4fab6e35a32e9449c7e4e545756439f62d73';
async function getEngine(){
  if(!engine)engine=(async()=>{
    const response=await fetch('vendor/sqljs/sql-wasm.wasm');if(!response.ok)throw new Error('SQLite engine download: HTTP '+response.status);
    const bytes=await response.arrayBuffer(),hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(v=>v.toString(16).padStart(2,'0')).join('');
    if(hash!==WASM_HASH)throw Object.assign(new Error('SQLite engine integrity mismatch.'),{code:'SQL_INTEGRITY'});
    return initSqlJs({wasmBinary:new Uint8Array(bytes),locateFile:file=>'vendor/sqljs/'+file});
  })();return engine;
}

// Improvement 2: IndexedDB cache of built query snapshots. Any cache failure (private mode,
// quota, blocked storage, stale entry) falls back to the normal build; it never blocks a query.
const CACHE_DB='seismic-sql-cache',CACHE_STORE='snapshots',CACHE_KEEP=2;
function cacheOpen(){
  return new Promise((resolve,reject)=>{
    if(typeof indexedDB==='undefined')return reject(new Error('IndexedDB unavailable'));
    const request=indexedDB.open(CACHE_DB,1);
    request.onupgradeneeded=()=>request.result.createObjectStore(CACHE_STORE,{keyPath:'key'});
    request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
  });
}
function cacheRequest(db,mode,work){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(CACHE_STORE,mode),store=tx.objectStore(CACHE_STORE);let result;
    const request=work(store);if(request)request.onsuccess=()=>{result=request.result;};
    tx.oncomplete=()=>resolve(result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
  });
}
async function cacheGet(key){const db=await cacheOpen();try{return await cacheRequest(db,'readonly',store=>store.get(key));}finally{db.close();}}
async function cacheDelete(key){const db=await cacheOpen();try{await cacheRequest(db,'readwrite',store=>store.delete(key));}finally{db.close();}}
async function cachePut(entry){
  const db=await cacheOpen();
  try{
    await cacheRequest(db,'readwrite',store=>store.put(entry));
    const entries=await cacheRequest(db,'readonly',store=>store.getAll());
    const old=entries.sort((x,y)=>y.savedAt-x.savedAt).slice(CACHE_KEEP);
    if(old.length)await cacheRequest(db,'readwrite',store=>{old.forEach(item=>store.delete(item.key));return null;});
  }finally{db.close();}
}

async function load(payload){
  const SQL=await getEngine(),started=Date.now();
  let key=null,cacheState='off';
  try{key=await SeismicSQL.fingerprint(payload);}catch(exc){key=null;}
  const fingerprintMs=Date.now()-started;
  if(key){
    try{
      const cached=await cacheGet(key);
      if(cached){
        try{
          // Stored as a Blob: Chromium refuses single IndexedDB values above ~133 MB, Blobs are kept apart.
          const bytes=new Uint8Array(await cached.file.arrayBuffer());
          const result=SeismicSQL.openCachedDatabase(SQL,bytes,cached,payload);
          Object.assign(result.metadata,{importMs:Date.now()-started,fingerprintMs,cache:'hit'});
          return result;
        }catch(exc){await cacheDelete(key).catch(()=>{});cacheState='stale';}
      }else cacheState='miss';
    }catch(exc){cacheState='off';}
  }
  const result=await SeismicSQL.createDatabase(SQL,payload,status=>postMessage({type:'progress',status}));
  Object.assign(result.metadata,{importMs:Date.now()-started,fingerprintMs,cache:cacheState});
  if(key&&cacheState!=='off'){
    // Saved after the answer is sent, so a slow disk never delays the first query.
    const {evidence,...stored}=result.metadata;
    const bytes=SeismicSQL.exportDatabase(result.db);
    setTimeout(()=>cachePut({key,format:SeismicSQL.cacheFormat,version:SeismicSQL.version,file:new Blob([bytes]),metadata:stored,savedAt:Date.now()}).catch(()=>{}),0);
  }
  return result;
}

self.onmessage=async event=>{
  const {id,type,payload,sql}=event.data||{};
  try{
    if(type==='load'){
      if(database){database.close();database=null;}metadata=null;
      const result=await load(payload);
      database=result.db;metadata=result.metadata;postMessage({id,result:metadata});
    }else if(type==='query'){
      if(!database||!metadata)throw Object.assign(new Error('Build the SQL query snapshot first.'),{code:'SQL_NOT_READY'});
      const result=SeismicSQL.execute(database,sql);
      Object.assign(result,{evidence:metadata.evidence,selectionKey:metadata.selectionKey,sourceRecordCount:metadata.recordCount,engine:metadata.engine});
      postMessage({id,result});
    }else throw new Error('Unknown SQL worker command.');
  }catch(exc){postMessage({id,error:{message:exc.message||String(exc),code:exc.code||'SQL_ERROR'}});}
};
