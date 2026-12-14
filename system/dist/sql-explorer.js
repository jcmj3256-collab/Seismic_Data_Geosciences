(function(root,factory){'use strict';const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.SeismicSQL=api;})(typeof globalThis==='object'?globalThis:this,function(){
  'use strict';
  const version='1.13.0',defaultLimit=5000;
  const recordColumns=Object.freeze([
    ['row_no','INTEGER'],['record_key','TEXT'],['catalogue_id','TEXT'],['event_id','TEXT'],['time','TEXT'],['year','INTEGER'],
    ['latitude','REAL'],['longitude','REAL'],['mag','REAL'],['mag_type','TEXT'],['depth_km','REAL'],['country_id','TEXT'],['admin1_id','TEXT'],
    ['provider','TEXT'],['location_source','TEXT'],['mag_source','TEXT'],['place','TEXT'],['identifier_kind','TEXT'],['original_fields','TEXT'],
    ['exact_group_key','TEXT'],['source_record_count','INTEGER']
  ]);
  const catalogColumns=Object.freeze([['catalogue_id','TEXT'],['label','TEXT'],['provider','TEXT'],['snapshot','TEXT'],['source_hash','TEXT'],['manifest_hash','TEXT'],['identifier_kind','TEXT'],['depth_unit','TEXT']]);
  const memberColumns=Object.freeze(['group_key','representative_key','member_key','catalogue_id','source_event_id']);
  const error=(message,code)=>Object.assign(new Error(message),{code});
  const copy=value=>JSON.parse(JSON.stringify(value??null));

  // A scanner, rather than splitting on semicolons, preserves literal strings and
  // comments. SQLite query_only and the derived-table wrapper are additional guards.
  function scanSQL(input){
    if(typeof input!=='string'||!input.trim())throw error('Enter one SELECT query.','SQL_INVALID');
    if(input.length>20000)throw error('SQL is limited to 20,000 characters.','SQL_INVALID');
    let i=0,end=input.length,terminated=false;const words=[];
    while(i<input.length){
      const c=input[i],n=input[i+1];
      if(/\s/.test(c)){i++;continue;}
      if(c==='-'&&n==='-'){i=input.indexOf('\n',i+2);if(i<0)i=input.length;continue;}
      if(c==='/'&&n==='*'){const next=input.indexOf('*/',i+2);if(next<0)throw error('Unclosed SQL comment.','SQL_INVALID');i=next+2;continue;}
      if(terminated)throw error('Only one SQL statement is allowed.','SQL_INVALID');
      if(c===';'){end=i;terminated=true;i++;continue;}
      if(c==="'"||c==='"'||c==='`'||c==='['){
        const close=c==='['?']':c;i++;let closed=false;
        while(i<input.length){if(input[i]===close){if(input[i+1]===close){i+=2;continue;}i++;closed=true;break;}i++;}
        if(!closed)throw error('Unclosed SQL string or identifier.','SQL_INVALID');continue;
      }
      const word=input.slice(i).match(/^[A-Za-z_][A-Za-z_0-9]*/);
      if(word){words.push(word[0].toUpperCase());i+=word[0].length;}else i++;
    }
    // Improvement: EXPLAIN QUERY PLAN is read-only and shows how SQLite runs a query (scan vs. index search).
    const plan=words[0]==='EXPLAIN'&&words[1]==='QUERY'&&words[2]==='PLAN';
    if(!['SELECT','WITH'].includes(words[plan?3:0]))throw error('Only SELECT or WITH queries are available (optionally preceded by EXPLAIN QUERY PLAN).','SQL_READ_ONLY');
    const forbidden=new Set(['PRAGMA','ATTACH','DETACH','INSERT','UPDATE','DELETE','DROP','ALTER','CREATE','VACUUM','ANALYZE','REINDEX','LOAD_EXTENSION','WRITEFILE','READFILE']);
    if(words.some(word=>forbidden.has(word)))throw error('This explorer accepts read-only queries only.','SQL_READ_ONLY');
    return {sql:input.slice(0,end).trim(),plan};
  }
  function validateSQL(input){return scanSQL(input).sql;}
  function scalar(value,type){
    if(value===null||value===undefined)return null;
    if(type==='REAL'||type==='INTEGER'){
      if(typeof value!=='number'||!Number.isFinite(value)||(type==='INTEGER'&&!Number.isInteger(value)))throw error('Invalid numeric value in the query snapshot.','SQL_DATA');
      return value;
    }
    if(typeof value==='object')return JSON.stringify(value);
    return String(value);
  }
  function projectRecord(row,index){
    const source={...row,row_no:index+1};
    source.catalogue_id=row.catalogue_id??row.catalog_id??row._catalog_id;
    source.record_key=row.record_key??row.id;
    source.event_id=row.event_id??row.source_event_id??row.id;
    source.source_record_count=row.source_record_count??1;
    if(!Number.isInteger(source.source_record_count)||source.source_record_count<1)throw error('Invalid source-member count.','SQL_DATA');
    if(!source.record_key||!source.catalogue_id)throw error('Records need catalogue and preserved row keys.','SQL_DATA');
    return recordColumns.map(([name,type])=>scalar(source[name],type));
  }
  function projectCatalog(row){
    const source={...row,catalogue_id:row.catalogue_id??row.id};
    if(!source.catalogue_id)throw error('Catalogue identity is missing.','SQL_DATA');
    if(source.label&&typeof source.label==='object')source.label=source.label.en??source.label.es??source.catalogue_id;
    source.source_hash=row.source_hash??row.sha256;
    source.manifest_hash=row.manifest_hash??row.manifest_sha256;
    return catalogColumns.map(([name,type])=>scalar(source[name],type));
  }
  async function createDatabase(SQL,payload,onProgress=()=>{}){
    if(!payload||!Array.isArray(payload.records)||!Array.isArray(payload.catalogs))throw error('The query snapshot is unavailable.','SQL_DATA');
    const db=new SQL.Database(),started=Date.now();
    try{
      db.run('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;');
      db.run('CREATE TABLE catalogs ('+catalogColumns.map(([name,type])=>name+' '+type+(name==='catalogue_id'?' PRIMARY KEY':'')).join(',')+');');
      db.run('CREATE TABLE records ('+recordColumns.map(([name,type])=>name+' '+type+(name==='row_no'?' PRIMARY KEY':'')).join(',')+', FOREIGN KEY(catalogue_id) REFERENCES catalogs(catalogue_id));');
      db.run('CREATE TABLE exact_membership ('+memberColumns.map(name=>name+' TEXT NOT NULL'+(name==='member_key'?' PRIMARY KEY':'')).join(',')+', FOREIGN KEY(catalogue_id) REFERENCES catalogs(catalogue_id));');
      db.run('BEGIN');
      const catalog=db.prepare('INSERT INTO catalogs VALUES('+catalogColumns.map(()=>'?').join(',')+')');
      try{for(const row of payload.catalogs)catalog.run(projectCatalog(row));}finally{catalog.free();}
      const insert=db.prepare('INSERT INTO records VALUES('+recordColumns.map(()=>'?').join(',')+')');
      try{
        for(let i=0;i<payload.records.length;i++){
          insert.run(projectRecord(payload.records[i],i));
          if(i%5000===0)onProgress({phase:'importing',loaded:i,total:payload.records.length});
        }
      }finally{insert.free();}
      const members=payload.exact_membership??[];
      if(!Array.isArray(members))throw error('Invalid exact-copy membership.','SQL_DATA');
      const grouped=new Map(payload.records.filter(r=>(r.source_record_count??1)>1).map(r=>[r.record_key??r.id,r]));
      const observed=new Map();const memberInsert=db.prepare('INSERT INTO exact_membership VALUES(?,?,?,?,?)');
      try{for(const member of members){
        const representative=grouped.get(member.representative_key);
        if(!representative||representative.exact_group_key!==member.group_key
            ||member.member_key!==member.catalogue_id+'~'+member.source_event_id
            ||memberColumns.some(k=>typeof member[k]!=='string'||!member[k]))throw error('Exact-copy membership does not match its representative.','SQL_DATA');
        memberInsert.run(memberColumns.map(k=>member[k]));
        if(!observed.has(member.representative_key))observed.set(member.representative_key,new Set());
        observed.get(member.representative_key).add(member.member_key);
      }}finally{memberInsert.free();}
      for(const [key,row] of grouped){
        if(observed.get(key)?.size!==row.source_record_count||!observed.get(key).has(key))throw error('Incomplete exact-copy membership.','SQL_DATA');
      }
      db.run('COMMIT');
      db.run('CREATE INDEX records_catalogue ON records(catalogue_id); CREATE INDEX records_year ON records(year);');
      // Improvement: indexes for the columns the examples and guided questions filter on
      // (mag_type = 'mww', mag >= x) and for the exact-copy membership join.
      db.run('CREATE INDEX records_mag_type ON records(mag_type); CREATE INDEX records_mag ON records(mag); CREATE INDEX membership_representative ON exact_membership(representative_key, group_key);');
      db.run('PRAGMA query_only=ON;');
      const metadata={recordCount:payload.records.length,catalogueCount:payload.catalogs.length,selectionKey:String(payload.key??''),importMs:Date.now()-started,
        engine:'SQLite via sql.js '+version,countUnit:payload.evidence?.count_unit??'source_records',exactMembershipCount:members.length,
        exactMembershipScope:'Only groups with multiple source members; singleton records have source_record_count=1.',
        recordColumns:recordColumns.map(([name,type])=>({name,type})),catalogColumns:catalogColumns.map(([name,type])=>({name,type})),memberColumns:memberColumns.map(name=>({name,type:'TEXT'})),evidence:copy(payload.evidence)};
      onProgress({phase:'ready',loaded:payload.records.length,total:payload.records.length});return {db,metadata};
    }catch(exc){db.close();throw exc;}
  }
  // Improvement 2: browser cache. The finished SQLite file is stored in IndexedDB under a
  // fingerprint of the exact rows, so the same selection opens without rebuilding the tables.
  const cacheFormat='seismic-sql-cache/2';
  // The key is a SHA-256 of what defines the selection: the evidence document the page already
  // builds (source-file hashes, filters, geography, grouping and the ordered event identifiers),
  // the catalogue rows and the counts. Volatile fields (creation time, page URL) are left out.
  const volatile=(name,value)=>name==='created_utc'||name==='view_url'?undefined:value;
  async function fingerprint(payload){
    if(!payload||!Array.isArray(payload.records)||!Array.isArray(payload.catalogs))throw error('The query snapshot is unavailable.','SQL_DATA');
    if(!payload.evidence||typeof payload.evidence!=='object')throw error('No selection evidence to identify the snapshot.','SQL_CACHE');
    const text=JSON.stringify([cacheFormat,version,payload.records.length,payload.exact_membership?.length??0,payload.catalogs.map(projectCatalog),payload.evidence],volatile);
    const digest=await globalThis.crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
    return cacheFormat+':'+[...new Uint8Array(digest)].map(v=>v.toString(16).padStart(2,'0')).join('');
  }
  // On top of the key, a cached file must match the selection's counts and a spread sample of rows.
  function sampleMatches(db,payload,samples=64){
    const n=payload.records.length;if(!n)return true;
    const statement=db.prepare('SELECT * FROM records WHERE row_no = ?');
    try{
      for(let s=0;s<Math.min(samples,n);s++){
        const i=Math.floor(s*(n-1)/Math.max(1,Math.min(samples,n)-1));
        statement.bind([i+1]);if(!statement.step())return false;
        const stored=statement.get(),expected=projectRecord(payload.records[i],i);statement.reset();
        if(JSON.stringify(stored)!==JSON.stringify(expected))return false;
      }
    }finally{statement.free();}
    return true;
  }
  // sql.js reopens the database inside export(), which resets connection settings: restore them.
  function exportDatabase(db){
    const bytes=db.export();
    db.run('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA query_only=ON;');
    return bytes;
  }
  function openCachedDatabase(SQL,bytes,cached,payload){
    if(!(bytes instanceof Uint8Array)||!cached||cached.format!==cacheFormat||cached.version!==version)throw error('Cache entry is not compatible.','SQL_CACHE');
    const started=Date.now(),db=new SQL.Database(bytes);
    try{
      db.run('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;');
      const count=table=>db.exec('SELECT COUNT(*) FROM '+table)[0].values[0][0];
      const indexes=new Set(db.exec("SELECT name FROM sqlite_master WHERE type='index'")[0]?.values.map(v=>v[0])??[]);
      if(count('records')!==payload.records.length||count('catalogs')!==payload.catalogs.length||count('exact_membership')!==(payload.exact_membership?.length??0)
          ||!['records_catalogue','records_year','records_mag_type','records_mag'].every(name=>indexes.has(name))
          ||!sampleMatches(db,payload))throw error('Cache entry does not match the selection.','SQL_CACHE');
      db.run('PRAGMA query_only=ON;');
      const metadata={...copy(cached.metadata),selectionKey:String(payload.key??''),evidence:copy(payload.evidence),countUnit:payload.evidence?.count_unit??'source_records',importMs:Date.now()-started,cache:'hit'};
      return {db,metadata};
    }catch(exc){db.close();throw exc;}
  }
  function execute(database,query,options={}){
    const {sql,plan}=scanSQL(query),limit=Number.isInteger(options.limit)&&options.limit>0?Math.min(options.limit,defaultLimit):defaultLimit;
    const started=Date.now(),statement=database.prepare(plan?sql:'SELECT * FROM (\n'+sql+'\n) AS explorer_result LIMIT '+(limit+1));
    const rows=[];let columns;
    try{
      columns=statement.getColumnNames();let bytes=0;
      while(statement.step()){
        const row=statement.get();bytes+=JSON.stringify(row).length;
        if(bytes>16000000)throw error('Query output exceeds the 16 MB result limit. Select fewer columns or use a smaller LIMIT.','SQL_RESULT_LIMIT');
        rows.push(row);if(rows.length>limit)break;
      }
    }finally{statement.free();}
    const truncated=rows.length>limit;if(truncated)rows.pop();
    return {sql,columns,rows,rowCount:rows.length,truncated,limit,elapsedMs:Date.now()-started};
  }
  function create(options={}){
    let worker=null,serial=0,pending=new Map(),ready=false,currentKey='',targetKey='',loading=null,disposed=false,generation=0,lastMetadata=null;
    const status=event=>{if(options.onStatus)options.onStatus(event);};
    function stop(reason=error('SQL operation cancelled.','SQL_CANCELLED')){
      generation++;if(worker)worker.terminate();worker=null;ready=false;currentKey='';targetKey='';loading=null;lastMetadata=null;
      for(const item of pending.values()){clearTimeout(item.timer);item.reject(reason);}pending.clear();
    }
    function ensureWorker(){
      if(disposed)throw error('SQL explorer is closed.','SQL_CLOSED');
      if(!worker){
        const factory=options.workerFactory||(url=>new Worker(url));worker=factory(options.workerURL||'sql-worker.js');
        worker.onmessage=event=>{
          const message=event.data||{};if(message.type==='progress'){status(message.status);return;}
          const item=pending.get(message.id);if(!item)return;clearTimeout(item.timer);pending.delete(message.id);
          if(message.error)item.reject(error(message.error.message,message.error.code||'SQL_ERROR'));else item.resolve(message.result);
        };
        worker.onerror=event=>{stop(error(event.message||'The SQL worker failed.','SQL_WORKER'));status({phase:'error',code:'SQL_WORKER'});};
      }
    }
    function request(type,data,timeout){
      ensureWorker();const id=++serial;
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{stop(error('SQL time limit reached. Rebuild the query snapshot before trying again.','SQL_TIMEOUT'));status({phase:'timeout'});},timeout);
        pending.set(id,{resolve,reject,timer});worker.postMessage({id,type,...data});
      });
    }
    async function setData(payload){
      const key=String(payload?.key??'');if(ready&&key&&key===currentKey)return {...lastMetadata,reused:true};
      if(loading&&key&&key===targetKey)return loading;
      stop();targetKey=key;status({phase:'initializing',total:payload?.records?.length??0});
      const ownGeneration=generation;
      loading=request('load',{payload},options.importTimeoutMs||60000).then(result=>{if(ownGeneration!==generation)throw error('The query snapshot changed.','SQL_CANCELLED');ready=true;currentKey=key;loading=null;lastMetadata=result;return result;},exc=>{if(ownGeneration===generation){stop(exc);status({phase:'error',code:exc.code});}throw exc;});
      return loading;
    }
    async function query(sql){
      validateSQL(sql);if(!ready)throw error('Build the SQL query snapshot first.','SQL_NOT_READY');
      const ownGeneration=generation;status({phase:'querying'});
      try{const result=await request('query',{sql},options.timeoutMs||10000);status({phase:'ready'});return result;}
      catch(exc){if(ownGeneration===generation&&exc.code!=='SQL_TIMEOUT')status({phase:'error',code:exc.code});throw exc;}
    }
    return Object.freeze({setData,query,cancel(){stop();status({phase:'cancelled'});},dispose(){stop();disposed=true;status({phase:'closed'});},isReady:()=>ready});
  }
  return Object.freeze({create,validateSQL,createDatabase,execute,fingerprint,exportDatabase,openCachedDatabase,cacheFormat,recordColumns,catalogColumns,memberColumns,version,defaultLimit});
});
