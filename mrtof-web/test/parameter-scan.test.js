import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server.js';
import {parseScanFile} from '../public/scan-viewer.js';
import {estimateScanMs,scanPlan,createScanner} from '../parameter-scan.js';

const config={type:'rf',selection:'flat',parameter:'flat-phase',lower:-0.1,upper:0.2,step:0.1,seconds:10};

test('scan time estimate includes first settle once and learns per-point overhead',()=>{
 const plan={count:4,dwell:10000,settling:500};
 assert.equal(estimateScanMs(plan,0,0),46500);
 assert.equal(estimateScanMs(plan,1,15250),32250);
 assert.equal(estimateScanMs(plan,2,26000),21500);
 assert.equal(estimateScanMs(plan,4,47500),0);
});

test('scan plans validate inputs, honor saved limits and count decimal steps',()=>{
 assert.equal(scanPlan(config,{}).count,4);
 assert.equal(scanPlan({...config,upper:0.19},{}).count,3);
 for(const change of [{type:'bad'},{selection:'reference'},{parameter:'bad'},{lower:null},{upper:-1},
  {step:0},{seconds:0},{seconds:-1},{upper:360},{step:1},{step:1e-20},{parameter:'flat-frequency'}]){
  assert.throws(()=>scanPlan({...config,...change},{}));
 }
 const dc={...config,type:'dc',selection:'cool',parameter:'flat-cool-f1',upper:51};
 assert.throws(()=>scanPlan(dc,{dacVersion:'100V'}));
 assert.equal(scanPlan(dc,{dacVersion:'140V'}).count,512);
});

test('minimum steps apply to voltage, amplitude, phase and MHz frequency scans',()=>{
 const prefs={dacVersion:'100V',flatAfgMaxVpp:2};
 for(const [changes,step] of [
  [{type:'dc',selection:'cool',parameter:'flat-cool-f1'},0.1],
  [{parameter:'flat-v-afg'},0.1],
  [{parameter:'flat-phase'},0.1],
  [{parameter:'flat-frequency',initialFrequency:1},0.000001],
 ]){
  const input={...config,...changes,lower:1,upper:1+step,step};
  assert.equal(scanPlan(input,prefs).count,2);
  for(const invalid of [0,-step,step*0.99])
   assert.throws(()=>scanPlan({...input,step:invalid},prefs),/Minimum step size/);
 }
});

async function client(t,live=false,options={}){
 const dir=await mkdtemp(join(tmpdir(),'scan-'));
 const settingsFile=join(dir,'settings.json');
 await writeFile(settingsFile,'{}');
 const server=createApp({live,settingsFile,...options,trapPresetsFile:join(dir,'trap.json'),mrtofPresetsFile:join(dir,'mrtof.json')});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{
  await new Promise(resolve=>server.close(resolve));
  await rm(dir,{recursive:true,force:true});
 });
 const base='http://127.0.0.1:'+server.address().port+'/api/';
 const session=async()=> (await fetch(base+'session')).json();
 const {token}=await session();
 const post=(path,body={},key=token)=>fetch(base+path,{method:'POST',body:JSON.stringify(path==='scan/start'?{folder:dir,filename:'scan-'+Date.now(),...body}:body),
  headers:{'Content-Type':'application/json','X-MRTOF-Token':key}});
 return {session,post,dir};
}

test('simulation locks acquisition and settings until matching stop or automatic completion',async t=>{
 const {session,post}=await client(t,false,{scanOptions:{
  wait:(ms,_,opts)=>delay(ms===10000?ms:5,undefined,opts),fitter:async()=>{throw Error('no fit');}
 }});
 assert.equal((await post('scan/start',config,'other')).status,403);
 assert.equal((await post('mcs/spectrum',{range:[1,3]})).status,200);
 const blocked=await post('scan/start',config);
 assert.equal(blocked.status,409);
 assert.equal((await blocked.json()).code,'SCAN_ROI_REQUIRED');
 assert.equal((await session()).scan.running,false);
 assert.equal((await post('mcs/spectrum',{roi:[1.1,1.5]})).status,200);
 assert.equal((await post('scan/start',{...config,step:-1})).status,400);
 const first=await (await post('scan/start',config)).json();
 assert.equal(first.running,true);
 assert.equal(first.point,1);
 assert.equal((await session()).scan.id,first.id);
 for(const path of ['scan/start','mcs/start','mcs/stop','mcs/spectrum','device-preferences','trap-dac/write',
   'acquisition/default','afg/phase','stage','activate','hv/write','timing-default']){
  const response=await post(path);
  assert.equal(response.status,409,path);
  if(path!=='scan/start')assert.match((await response.json()).error,/Stop the parameter scan/);
 }
 assert.equal((await post('scan/stop',{id:'stale'})).status,409);
 assert.equal((await post('scan/stop',{id:first.id},'other')).status,403);
 assert.equal((await session()).scan.running,true);
 assert.equal((await (await post('scan/stop',{id:first.id})).json()).reason,'stopped');
 const second=await (await post('scan/start',{...config,seconds:0.02})).json();
 assert.notEqual(second.id,first.id);
 assert.equal((await post('scan/stop',{id:first.id})).status,409);
 for(let i=0;i<100&&(await session()).scan.running;i++)await delay(20);
 const {scan}=await session();
 assert.equal(scan.running,false);
 assert.equal(scan.reason,'complete');
 assert.ok(scan.revision>second.revision);
 assert.equal((await post('mcs/spectrum',{roi:null})).status,200);
 assert.equal((await (await post('scan/start',config)).json()).code,'SCAN_ROI_REQUIRED');
});

test('live server refuses simulated scan controls',async t=>{
 const {post}=await client(t,true);
 for(const path of ['scan/start','scan/stop'])assert.equal((await post(path,config)).status,409);
});

function fixture(){
 const calls=[];
 let time=0,base=0;
 const devices={
  async status(){calls.push('poll');time+=100;return {runtimeMs:time,sweeps:time/10,running:true,time:'t'+time};},
  async settings(){return {filename:'example.mpa'};},
  async prepare(){return {flat:{frequencyHz:1e6,amplitude:0.5,amplitudeUnit:'VPP'}};},
  async temperature(){calls.push('temp');return {temperatureC:21,temperatureSigmaC:0.02};},
  async write(value){calls.push(value);},
  async restore(){calls.push('restore');},
  async spectrum(){
   calls.push('roi');base+=5;
   return {counts:[base,base*2,base],firstBinTimeNs:1000,binWidthNs:1};
  }
 };
 return {calls,devices};
}

test('live route with injected devices settles, samples, restores and writes exclusive CRLF results',async t=>{
 const {calls,devices}=fixture();
 const {dir,post,session}=await client(t,true,{scanDevices:()=>devices,
  scanOptions:{wait:async ms=>{calls.push('wait '+ms);}}});
 await post('mcs/spectrum',{roi:[1,1.003]});
 const input={...config,lower:0,upper:0.1,live:true,settling:0.25,filename:'result.tsv'};
 async function run(options){
  const response=await post('scan/start',options);
  assert.equal(response.status,200);
  for(let i=0;i<100;i++){
   const {scan}=await session();
   if(!scan.running)return scan;
   await delay(10);
  }
  assert.fail('scan did not finish');
 }
 const state=await run(input);
 assert.equal(state.reason,'complete',state.alert);
 assert.deepEqual(calls.filter(v=>v!=='poll'),['temp',0,'wait 5000','roi','wait 10000','roi','temp',0.1,'wait 250','roi','wait 10000','roi','restore']);
 const file=join(dir,input.filename);
 const data=await readFile(file,'utf8');
 const saved=parseScanFile(data);
 assert.equal(saved.parameter,'flat-phase');
 assert.equal(saved.rows.length,2);
 assert.equal(saved.rows[0].rate_Hz,100);
 assert.match(data,/^MCS filename\texample.mpa\r\n/);
 assert.ok(data.includes('frequency_Hz\t1000000'));
 const [header,line,second]=data.split('\r\n\r\n')[1].split('\r\n');
 assert.ok(second);
 const fields=header.split('\t');
 assert.deepEqual(fields.slice(0,8),['value','start_UTC','end_UTC','elapsed_s','start_sweep','end_sweep',
  'temperature_C','temperature_C_uncertainty']);
 for(const point of [line,second])assert.equal(point.split('\t').length,fields.length);
 const row=Object.fromEntries(fields.map((key,i)=>[key,line.split('\t')[i]]));
 assert.equal(row.center_source,'centroid');
 assert.equal(Number(row.center_us),1.001);
 assert.equal(row.FWTM_ns,'NAN');
 assert.equal(row.temperature_C_uncertainty,'0.02');
 assert.equal(row.start_sweep,'30');
 assert.equal(row.end_sweep,'50');
 assert.equal(row.rate_Hz,'100');
 assert.match((await run(input)).alert,/already exists/);
 assert.equal(await readFile(file,'utf8'),data);
 assert.equal((await run({...input,folder:join(dir,'absent')})).reason,'error');
 assert.equal(calls.filter(v=>v==='restore').length,1);
});

test('three consecutive MCS failures abort, intervening success resets retries, idle aborts immediately',async()=>{
 for(const idle of [true,false]){
  const {devices,calls}=fixture();
  const poll=devices.status;
  let tries=0;
  devices.status=async()=>{
   tries++;
   if(tries<=2||tries>4){
    if(idle&&tries>4)return {running:false};
    throw Error('timeout');
   }
   return poll();
  };
  const events=[];
  let resolve;
  const finish=new Promise(r=>{resolve=r;});
  const scan=createScanner(state=>{events.push(state);if(!state.running)resolve(state);},{
   wait:async()=>{},openFile:async()=>({close:async()=>{}}),
  });
  scan.start(config,{},scanPlan(config,{}),devices);
  const last=await finish;
  assert.equal(tries,idle?5:7);
  assert.match(last.alert,idle?/idle/:/3\/3/);
  assert.equal(calls.at(-1),'restore');
  assert.equal(events.filter(event=>event.alert?.includes('Retrying')).length,idle?2:4);
 }
});

test('stopping in the first settle restores once and keeps the lock through cleanup',async()=>{
 const {devices,calls}=fixture();
 let settled,release;
 const ready=new Promise(resolve=>{settled=resolve;});
 const cleanup=new Promise(resolve=>{release=resolve;});
 devices.restore=async()=>{calls.push('restore');await cleanup;throw Error('readback failed');};
 const scan=createScanner(state=>{if(state.phase==='Settling')settled();},{
  openFile:async()=>({close:async()=>calls.push('closed')}),
 });
 scan.start(config,{},scanPlan(config,{}),devices);
 await ready;
 const result=scan.stop();
 await delay(0);
 assert.equal(scan.state().running,true);
 assert.equal(calls.at(-1),'restore');
 release();
 const final=await result;
 assert.equal(final.running,false);
 assert.match(final.alert,/restore original setting.*readback failed/);
 assert.deepEqual(calls.slice(-2),['restore','closed']);
 assert.equal(calls.includes('roi'),false);
});

test('an idle MCS prevents preparing the device and opening a scan file',async()=>{
 let finish;
 const done=new Promise(resolve=>{finish=resolve;});
 const scan=createScanner(state=>{if(!state.running)finish(state);});
 scan.start(config,{},scanPlan(config,{}),{status:async()=>({running:false})});
 assert.match((await done).alert,/MCS is idle/);
});

test('live DAC mapping and readback are verified and the original value restored',async()=>{
 const {liveScanDevices}=await import('../scan-devices.js');
 const {defaultTrapDacConnections}=await import('../public/trap-voltages.js');
 const input={...config,type:'dc',selection:'cool',parameter:'flat-cool-f1'};
 const prefs={dacVersion:'100V'};
 const writes=[];
 const devices=liveScanDevices(input,scanPlan(input,prefs),{
  target:{},prefs,readRf:async()=>({}),
  trapSource:()=>({target:{},connections:defaultTrapDacConnections()}),
  dacReader:async()=>1.25,
  dacWriter:async(_,dac,channel,value)=>{
   writes.push([dac,channel,value]);
   return {setpoint:value,readback:value===0?0.02:value};
  },
 });
 await devices.prepare();
 await devices.write(0.1);
 await assert.rejects(devices.write(0),/mismatch/);
 await devices.restore();
 assert.deepEqual(writes,[[0,1,0.1],[0,1,0],[0,1,1.25]]);
});

test('scan files create only missing subfolders of a verified mount',async t=>{
 const {openScanFile}=await import('../scan-results.js');
 const {verifyDataDirectory}=await import('../data-server-storage.js');
 const {mkdir,symlink,readdir}=await import('node:fs/promises');
 const dir=await mkdtemp(join(tmpdir(),'scan-folder-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const {directory:base,mount}=await verifyDataDirectory(dir);
 const settings={dataServerMountPoint:base,dataServerFilesystem:mount};
 const input={folder:process.platform==='win32'?join(base,'data','261216','scans'):'/data/261216/scans/',
  defaultFolder:true,filename:'result.tsv'};
 const create=(options,storage=settings)=>openScanFile(options,storage,{label:'Phase',unit:'°'},
  {filename:'run.mpa',rf:{},mode:'SIMULATION',channel:0,roi:[1,2]},new AbortController().signal);
 const file=await create(input);
 await file.close();
 assert.equal(file.path,join(base,'data','261216','scans','result.tsv'));
 await assert.rejects(create(input),/already exists/);
 const custom=await create({...input,defaultFolder:false,folder:join(base,'custom','scans')});
 await custom.close();
 const missing=join(base,'unmounted');
 await assert.rejects(create({...input,folder:join(missing,'scans')},{...settings,dataServerMountPoint:missing}));
 assert.ok(!(await readdir(base)).includes('unmounted'));
 await assert.rejects(create({...input,folder:join(base,'unverified','scans')},
  {...settings,dataServerFilesystem:{...mount,source:'//missing/share'}}),/not mounted/);
 assert.ok(!(await readdir(base)).includes('unverified'));
 if(process.platform!=='win32'){
  const target=join(base,'elsewhere');
  await mkdir(target);
  await symlink(target,join(base,'link'));
  await assert.rejects(create({...input,folder:join(base,'link','scans')}),/Unsafe/);
  assert.deepEqual(await readdir(target),[]);
 }
});

test('completion and Stop Scan restore the measured RF value before unlocking',async()=>{
 const {liveScanDevices}=await import('../scan-devices.js');
 for(const cancel of [false,true]){
  const input={...config,simulatedOriginal:82};
  const plan=scanPlan(input,{});
  const writes=[];
  const rf=liveScanDevices(input,plan,{
   prefs:{flatAfgChannel:'1'},target:{},
   readRf:async()=>({flat:{waveform:'SIN',burst:true,phaseDeg:-45,outputActive:true}}),
   rfWriter:async(_,kind,value)=>{assert.equal(kind,'phase');writes.push(value);},
  });
  const {devices}=fixture();
  let finish;
  const done=new Promise(resolve=>{finish=resolve;});
  const scan=createScanner(state=>{
   if(cancel&&state.phase==='Settling')void scan.stop();
   if(!state.running)finish(state);
  },{wait:async()=>{},openFile:async()=>({append:async()=>{},close:async()=>{}})});
  scan.start(input,{},plan,{...devices,prepare:rf.prepare,write:rf.write,restore:rf.restore});
  const final=await done;
  assert.equal(final.reason,cancel?'stopped':'complete');
  assert.equal(final.value,-45);
  assert.deepEqual(writes,cancel?[-0.1,-45]:[-0.1,0,0.1,0.2,-45]);
 }
});

test('a new session restores the running scan configuration and every plot metric',async t=>{
 const metric=value=>({value,sigma:0.001});
 const {session,post,dir}=await client(t,false,{scanOptions:{
  openFile:async()=>({append:async()=>{},close:async()=>{}}),
  wait:async(ms,_,options)=>delay(ms===500?10000:2,undefined,options),
  fitter:async()=>({success:true,model:'dualExpGaussian',params:{
   center:metric(1.2),amplitude:metric(200),sigma:metric(0.01),
   leftSwitching:metric(0.02),rightSwitching:metric(0.03),fwhm:metric(0.04),
  },metrics:{skewness:0.07,skewnessSigma:0.01}}),
 }});
 await post('mcs/spectrum',{roi:[1,2]});
 const {id}=await (await post('scan/start',{...config,filename:'phase.tsv',settling:0.5})).json();
 try{
  let scan;
  for(let i=0;i<100;i++){
   ({scan}=await session());
   if(scan.rows?.length)break;
   await delay(10);
  }
  assert.ok(scan.running);
  assert.equal(scan.rows.length,1);
  assert.equal(scan.parameter,config.parameter);
  assert.deepEqual(scan.configuration,{...config,settling:0.5,filename:'phase.tsv',
   folder:dir,defaultFolder:false,defaultFilename:false,initialFrequency:null});
  for(const key of ['rate_Hz','center_us','FWHM_ns','skewness_percent','temperature_C']){
   assert.ok(Number.isFinite(scan.rows[0][key]),key);
   assert.ok(Number.isFinite(scan.rows[0][key+'_uncertainty']),key);
  }
 }finally{await post('scan/stop',{id});}
});
