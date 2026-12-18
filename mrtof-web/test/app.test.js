import test from 'node:test';
import assert from 'node:assert/strict';
import {get} from 'node:http';
import net from 'node:net';
import {EventEmitter} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp,defaultBindHost} from '../server.js';
import {compile,exchange} from '../protocol.js';
import {calculate} from '../public/calculator.js';
import {previewBN2VetoRegisters} from '../bn2-veto.js';
import {scanTofShift,scanFolderDefault,scanFilenameDefault,scanPlotLayout,bindScanInput,scanBounds,scanParameters,trapVoltageFieldIds,validateTrapPreset,trapDacRows,trapDacPhases,emptyTrapDacConnections,defaultTrapDacConnections,validateTrapDacConnections,restoreSavedTrapDacConnections,stepTrapDacNumber,conflictingTrapDacAssignments,repairLegacyTrapDacConnections,stepTrapVoltageText,trapVoltageCounts,trapReadbackDiffers,parseTrapVoltageText,scaleTrapVoltageText,shiftTrapVoltageText,initializeTrapDacReadback} from '../public/trap-voltages.js';
import {readTrapDacChannel,readTrapDacSnapshot,trapDacReadPlan,writeTrapDacChannel,writeAndReadTrapDacChannel} from '../trap-dac.js';
import {createTrapPresetStore} from '../trap-presets.js';
const seed=JSON.parse(await readFile(new URL('../public/seed.json',import.meta.url)));
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r(s.address().port)));
const close=s=>new Promise(r=>s.close(r));
test('committed timing updates reach two control streams and replay after reconnect',async()=>{
 const server=createApp();
 const handle=server.listeners('request')[0];
 const streams=[];
 async function request(url,body,headers={}){
  const res=Object.assign(new EventEmitter(),{
   writes:[],
   writeHead(status){this.status=status;},
   write(data){this.writes.push(data);},
   end(data){this.body=JSON.parse(data);},
  });
  await handle({url,method:body?'POST':'GET',headers:{host:'localhost',...headers},
   async *[Symbol.asyncIterator](){yield JSON.stringify(body);}},res);
  return res;
 }
 async function subscribe(){
  const response=await request('/api/acquisition/events?controls=1');
  streams.push(response);
  return response;
 }
 const updates=res=>res.writes.filter(write=>write.startsWith('event: control\n'))
  .map(write=>JSON.parse(write.split('\n')[1].slice('data: '.length)));
 try{
  const first=await subscribe(),second=await subscribe();
  const {token}= (await request('/api/session')).body;
  const {parameters}= (await request('/api/parameters')).body;
  parameters.M_Period++;
  const headers={'x-mrtof-token':token,'content-type':'application/json','x-mrtof-client':'first'};
  const rejected=await request('/api/calculate',{parameters:{...parameters,M_Period:-1}},headers);
  assert.equal(rejected.status,400);
  assert.deepEqual(updates(second),[]);
  const accepted=await request('/api/calculate',{parameters},headers);
  assert.equal(accepted.status,200);
  const [change]=updates(first);
  assert.equal(change.key,'timing');
  assert.equal(change.origin,'first');
  assert.equal(change.value.parameters.M_Period,parameters.M_Period);
  assert.deepEqual(updates(second),[change]);
  second.emit('close');
  parameters.M_Period++;
  await request('/api/calculate',{parameters},headers);
  const latest=updates(first).at(-1);
  assert.equal(latest.value.parameters.M_Period,parameters.M_Period);
  assert.deepEqual(updates(second),[change]);
  assert.deepEqual(updates(await subscribe()),[latest]);
 }finally{for(const stream of streams)stream.emit('close');}
});
test('Linux defaults to the wired IPv4 address and falls back to loopback',()=>{
 const wifi={address:'192.0.2.20',family:'IPv4',internal:false};
 const wired={address:'192.0.2.10',family:'IPv4',internal:false};
 const wiredV6={address:'fe80::1',family:'IPv6',internal:false};
 assert.equal(defaultBindHost({wlan0:[wifi],eth0:[wiredV6,wired]},'linux'),wired.address);
 assert.equal(defaultBindHost({enx1234abcd:[wired]},'linux'),wired.address);
 assert.equal(defaultBindHost({wlan0:[wifi],eth0:[wiredV6]},'linux'),'127.0.0.1');
 assert.equal(defaultBindHost({en0:[wired]},'darwin'),'127.0.0.1');
});
test('HTTP accepts the configured LAN Host and rejects unrelated hosts',async()=>{
 const server=createApp({host:'192.0.2.10'});
 const port=await listen(server);
 const statusFor=host=>new Promise((resolve,reject)=>{
  get({hostname:'127.0.0.1',port,path:'/api/session',headers:{Host:host}},response=>{
   response.resume();
   resolve(response.statusCode);
  }).on('error',reject);
 });
 try{
  assert.equal(await statusFor('192.0.2.10'),200);
  assert.equal(await statusFor(`192.0.2.10:${port}`),200);
  assert.equal(await statusFor(`127.0.0.1:${port}`),200);
  assert.equal(await statusFor('unrelated.example'),403);
 }finally{await close(server);}
});
test('scan output defaults use Node platform, time zone and parameter label',()=>{
 const path='H:\\data\\261215\\runs\\';
 assert.equal(scanFolderDefault(path,'win32'),'H:\\data\\261215\\scans\\');
 assert.equal(scanFolderDefault(path,'linux'),'/data/261215/scans/');
 assert.equal(scanFolderDefault('/data/runs/archive/','linux'),'/data/runs/archive/');
 assert.equal(scanFolderDefault('/data/runs/runs/','darwin'),'/data/runs/scans/');
 assert.equal(scanFolderDefault('h:\\my data\\test','darwin'),'/my data/test');
 assert.equal(scanFolderDefault('/data/runs','linux'),'/data/runs');
 const now=new Date('2026-12-15T15:03:04Z');
 assert.equal(scanFilenameDefault('Frequency','Asia/Tokyo',now),'000304_Frequency.txt');
 assert.equal(scanFilenameDefault('Flat Trap · RF DC','UTC',now),'150304_Flat_Trap_RF_DC.txt');
});

test('scan ToF shifts use the first center or centroid in ns and preserve gaps',()=>{
 const first={center_us:100,center_us_uncertainty:0.003};
 const second={center_us:100.125,center_us_uncertainty:0.004};
 const centroid={center_us:99.875,center_us_uncertainty:null};
 assert.deepEqual(scanTofShift([first,second,centroid]),{y:[0,125,-125],errors:[0,5,null]});
 assert.deepEqual(scanTofShift([centroid,{},first]),{y:[0,null,125],errors:[0,null,null]});
 assert.deepEqual(scanTofShift([{center_us:null},second]),{y:[null,null],errors:[null,null]});
 assert.equal(first.center_us,100);
});

test('scan plot labels both axes and only shows a defined scan range',()=>{
 const single=scanPlotLayout('Rate','None','flat-cool-f4','V',-5,0);
 assert.equal('yaxis2' in single,false);
 assert.equal(single.yaxis.visible,true);
 const layout=scanPlotLayout('Rate','FWHM','flat-cool-f4','V',-5,0);
 assert.deepEqual(layout.xaxis.range,[-5,0]);
 assert.equal(layout.xaxis.title.text,'F4 Cool [V]');
 assert.equal(layout.yaxis.title.text,'Rate [events/s]');
 assert.equal(layout.yaxis2.title.text,'FWHM [ns]');
 assert.equal(layout.yaxis2.side,'right');
 assert.deepEqual(layout.shapes,[]);
 const current=scanPlotLayout('Rate','FWHM','flat-cool-f4','V',-5,5,0);
 const [line]=current.shapes;
 assert.equal(line.line.dash,'dash');
 assert.deepEqual([line.xref,line.x0,line.x1,line.yref,line.y0,line.y1],['x',0,0,'paper',0,1]);
 assert.deepEqual(current.annotations,[]);
 const other=scanPlotLayout('Skewness','ToF center','reference-frequency','MHz',null,2);
 assert.equal(other.xaxis.title.text,'Reference Trap Frequency [MHz]');
 for(const [id,unit,caption] of [
  ['flat-phase','°','Flat Trap Phase'],['analyte-v-afg','Vpp','Analyte Trap Amplitude'],
  ['analyte-cool-v1','V','Analyte Trap V1 Cool'],['reference-cool-v1','V','Reference Trap V1 Cool'],
 ]){
  assert.equal(scanPlotLayout('Rate','FWHM',id,unit,0,1).xaxis.title.text,caption+' ['+unit+']');
 }
 assert.equal(other.xaxis.showticklabels,false);
 assert.equal(other.yaxis.title.text,'Skewness [%]');
 assert.equal(other.yaxis2.title.text,'ToF center shift [ns]');
 const title=(us)=>scanPlotLayout('ToF center','Rate','flat-phase','°',0,1,null,us).yaxis.title.text;
 assert.equal(title(102.123456),'ToF center - 102123.46 [ns]');
 assert.equal(title(1.25),'ToF center - 1250.00 [ns]');
 assert.equal(title(null),'ToF center shift [ns]');
});

test('scan arrows preserve decimal places and stop at bounds, while Enter clamps',()=>{
 const input=Object.assign(new EventTarget(),{
  value:'9.90',selectionStart:3,min:'0',max:'10',
  setSelectionRange(start){this.selectionStart=start;},
 });
 bindScanInput(input);
 const key=key=>input.dispatchEvent(Object.assign(new Event('keydown',{cancelable:true}),{key}));
 key('ArrowUp');
 assert.equal(input.value,'10.00');
 assert.equal(input.selectionStart,4);
 key('ArrowUp');
 assert.equal(input.value,'10.00');
 key('ArrowDown');
 assert.equal(input.value,'9.90');
 input.value='-5';
 key('Enter');
 assert.equal(input.value,'0');
 key('ArrowDown');
 assert.equal(input.value,'0');
 input.value='12';
 input.dispatchEvent(new Event('blur'));
 assert.equal(input.value,'10');
 for(const min of ['0.1','0.000001']){
  input.min=min;
  input.value='0';
  key('Enter');
  assert.equal(input.value,min);
  input.selectionStart=min.length;
  key('ArrowDown');
  assert.equal(input.value,min);
 }
});

test('scan endpoints follow saved DAC and trap-specific AFG limits',()=>{
 for(const [dacVersion,max] of Object.entries({'100V':50,'140V':70,'200V':100,'350V':175}))
  assert.deepEqual(scanBounds('flat-cool-rf-dc',{dacVersion}),{min:-max,max});
 assert.ok(scanBounds('flat-cool-f1',{}).error);
 assert.deepEqual(scanBounds('flat-phase',{}),{min:-359,max:359});
 const prefs={flatAfgMaxVpp:'0.01',analyteAfgMaxVpp:'2.5',referenceAfgMaxVpp:'0.009'};
 assert.deepEqual(scanBounds('flat-v-afg',prefs),{min:0.01,max:0.01});
 assert.deepEqual(scanBounds('analyte-v-afg',prefs),{min:0.01,max:2.5});
 assert.ok(scanBounds('reference-v-afg',prefs).error);
 assert.ok(scanBounds('reference-v-afg',{}).error);
 assert.deepEqual(scanBounds('flat-frequency',{},1.2),{min:1.1,max:1.3});
 assert.deepEqual(scanBounds('flat-frequency',{},0.05),{min:0,max:0.15});
 assert.ok(scanBounds('flat-frequency',{},NaN).error);
});

test('single-parameter scans follow the DC grid and RF field units',()=>{
 const phases=trapDacPhases.map(([phase])=>scanParameters('dc',phase));
 assert.deepEqual(phases.map(fields=>fields.length),[12,12,16,8,16]);
 assert.deepEqual(phases.flat().map(field=>field.id).sort(),[...trapVoltageFieldIds].sort());
 assert.ok(phases.flat().every(field=>field.unit==='V'));
 for(const trap of ['analyte','flat','reference']){
  const expected=[
   {id:trap+'-frequency',label:'Frequency',unit:'MHz'},
   {id:trap+'-v-afg',label:'Amplitude',unit:'Vpp'},
  ];
  if(trap==='flat')expected.push({id:'flat-phase',label:'Phase',unit:'°'});
  assert.deepEqual(scanParameters('rf',trap),expected);
 }
});

test('Trap Voltages tab serves its trap assembly illustration',async()=>{
 const server=createApp({live:false});
 const handler=server.listeners('request')[0];
 const request=async url=>{
  const response={};
  await handler({method:'GET',url,headers:{host:'localhost'}},{
   writeHead(status,headers){response.status=status;response.headers=headers;},
   end(body){response.body=body;},
  });
  return response;
 };
 const page=await request('/');
 assert.equal(page.status,200);
 const trapSection=page.body.toString().match(/<section[^>]*data-page="trap-voltages"[^>]*>([\s\S]*?)<\/section>/);
 assert.ok(trapSection);
 assert.match(trapSection[1],/<div class="trap-toolbar">\s*<div class="trap-title-controls">\s*<h2>Trap Voltages<\/h2>\s*<div class="trap-scale-controls trap-actions">/);
 assert.match(trapSection[1],/<button id="trapScale"[^>]*>Scale<\/button>\s*<input id="trapScaleFactor"[^>]*min="0" max="2" step="0.01" value="1.00"/);
 assert.match(trapSection[1],/<button id="trapShift"[^>]*>Shift<\/button>\s*<input id="trapShiftOffset"[^>]*min="-1.00" max="1.00" step="0.01" value="0.00"/);
 assert.match(trapSection[1],/<button id="trapSetAll"[^>]*\bhidden\b[^>]*>Set All<\/button>/);
 assert.match(trapSection[1],/<button id="trapLoadPreset"[^>]*>Load<\/button>/);
 assert.match(trapSection[1],/<button id="trapRead"[^>]*>Read<\/button>\s*<button id="trapLoadPreset"/);
 assert.match(trapSection[1],/<p[^>]*id="trapReadStatus"[^>]*>/);
 assert.match(trapSection[1],/<progress id="trapSetAllProgress"[^>]*\bhidden\b[^>]*><\/progress>/);

 assert.match(trapSection[1],/<button id="trapSavePreset"[^>]*>Save<\/button>/);
 assert.match(trapSection[1],/<button id="trapParameterScans" type="button" aria-expanded="false" aria-controls="trapScanSettings"[^>]*>Parameter Scans<\/button>\s*<button id="trapDefineDac"/);
 assert.match(trapSection[1],/<div class="trap-footer">[\s\S]*?<button id="trapDefineDac"[^>]*>Define DAC Connections<\/button>/);
 assert.match(trapSection[1],/<dialog id="trapDacDialog"[^>]*>/);
 assert.match(trapSection[1],/<tbody id="trapDacRows"><\/tbody>/);
 for(const [,label] of trapDacPhases)assert.ok(trapSection[1].includes(`<th scope="col">${label}</th>`));
 assert.match(trapSection[1],/<button id="trapDacSave"[^>]*>Save<\/button>/);
 assert.match(trapSection[1],/<button id="trapDacCancel"[^>]*>Cancel<\/button>/);

 assert.match(trapSection[1],/<dialog id="trapSaveDialog"[^>]*>/);
 assert.match(trapSection[1],/<input[^>]*id="trapPresetName"[^>]*maxlength="40"[^>]*required/);
 assert.match(trapSection[1],/<textarea id="trapPresetDescription"[^>]*maxlength="256"/);
 assert.match(trapSection[1],/<dialog id="trapLoadDialog"[^>]*>/);
 assert.match(trapSection[1],/<select id="trapPresetList"[^>]*size="8"/);
 assert.match(trapSection[1],/<div id="trapSelectedDescription"[^>]*>/);
 for(const [id,label] of [['trapLoadConfirm','Load'],['trapLoadCancel','Cancel'],['trapDeletePreset','Delete']]){
  assert.match(trapSection[1],new RegExp(`<button id="${id}"[^>]*>${label}</button>`));
 }

 assert.match(page.body.toString(),/<script type="module" src="\/trap-voltages\.js"><\/script>/);
 const presetScript=await request('/trap-voltages.js');
 assert.equal(presetScript.status,200);
 assert.equal(presetScript.headers['Content-Type'],'text/javascript');

 assert.match(trapSection[1],/<div class="trap-assembly-layout">\s*<img[^>]*>\s*<div class="trap-labels">\s*<span>Analyte Trap<\/span>\s*<span>Reference Trap<\/span>\s*<\/div>/);
 assert.match(trapSection[1],/<img[^>]*src="\/trap-assembly\.png"/);
 assert.match(trapSection[1],/<div class="analyte-trap-voltage-labels"[^>]*>\s*<span>Shim<\/span>\s*<span>V3<\/span>\s*<span>V2<\/span>\s*<span>V1<\/span>/);
 assert.match(trapSection[1],/<div class="reference-trap-voltage-labels"[^>]*>\s*<span>V1<\/span>\s*<span>V2<\/span>\s*<span>V3<\/span>\s*<span>Shim<\/span>/);
 assert.match(trapSection[1],/<div class="analyte-trap-phase-labels"[^>]*>\s*<span>Acc\. A<\/span>\s*<span>Acc\. R<\/span>\s*<span>Cool<\/span>\s*<span>Xfer<\/span>\s*<span>Thru<\/span>/);
 const rfControls=trapSection[1].split('<div class="trap-assembly-layout">')[0];
 assert.deepEqual([...rfControls.matchAll(/<input id="([^"]+)" type="(?:number" step="any|text" inputmode="decimal)"[^>]*>/g)].map(match=>match[1]),[
  'analyte-frequency','analyte-v-afg','flat-frequency','flat-v-afg','flat-phase','reference-frequency','reference-v-afg',
 ]);
 assert.equal(rfControls.match(/-frequency" type="text" inputmode="decimal"/g).length,3);
 const grids=[...trapSection[1].matchAll(/<div class="trap-voltage-grid">([\s\S]*?)<\/div>/g)];
 assert.equal(grids.length,3);
 const spacer='<span class="trap-voltage-grid-spacer" aria-hidden="true"></span>';
 assert.equal(grids[0][1].slice(0,grids[0][1].indexOf(spacer)).match(/<input /g).length,4);
 assert.ok(grids[2][1].indexOf(spacer)<grids[2][1].indexOf('<input '));
 assert.equal(grids[0][1].split(spacer).length,2);
 assert.equal(grids[2][1].split(spacer).length,2);

 const phaseNames=['acc','cool','xfer','thru'];
 for(const [index,trap,electrodes] of [[0,'analyte',['shim','v3','v2','v1']],[2,'reference',['v1','v2','v3','shim']]]){
  const fields=[...grids[index][1].matchAll(/<input id="([^"]+)"[^>]*type="text" inputmode="decimal"[^>]*>/g)];
  assert.deepEqual(fields.map(([,id])=>id),phaseNames.flatMap(phase=>electrodes.map(electrode=>`${trap}-${phase}-${electrode}`)));
  assert(fields.every(([tag])=>!(/\svalue=/.test(tag))));
 }
 assert.match(trapSection[1],/<div class="flat-trap-voltage-labels"[^>]*>\s*<span>F1<\/span>\s*<span>F2<\/span>\s*<span>F3<\/span>\s*<span>F4<\/span>\s*<span>F5<\/span>\s*<span>F6<\/span>\s*<span>F7<\/span>\s*<span[^>]*>RF<sub>DC<\/sub><\/span>/);
 const flatGrid=grids[1][1];
 assert.equal(flatGrid.split(spacer).length,2);
 assert.equal(flatGrid.split(spacer)[0].match(/<input /g).length,24);
 const flatFields=[...flatGrid.matchAll(/<input id="([^"]+)"[^>]*type="text" inputmode="decimal"[^>]*>/g)];
 assert.deepEqual(flatFields.map(([,id])=>id),['acc-a','acc-r','cool','thru'].flatMap(phase=>[...Array.from({length:7},(_,n)=>`flat-${phase}-f${n+1}`),`flat-${phase}-rf-dc`]));
 assert(flatFields.every(([tag])=>!(/\svalue=/.test(tag))));
 const picture=await request('/trap-assembly.png');
 assert.equal(picture.status,200);
 assert.equal(picture.headers['Content-Type'],'image/png');
 assert.deepEqual(picture.body,await readFile(new URL('../public/trap-assembly.png',import.meta.url)));
});
test('Trap Voltages preset schema matches all 64 fields and enforces name and description limits',async()=>{
 const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
 const section=html.match(/<section[^>]*data-page="trap-voltages"[^>]*>([\s\S]*?)<\/section>/)[1];
 const grids=[...section.matchAll(/<div class="trap-voltage-grid">([\s\S]*?)<\/div>/g)].map(m=>m[1]).join('');
 const fieldIds=[...grids.matchAll(/<input id="([^"]+)"[^>]*type="text" inputmode="decimal"[^>]*>/g)].map(([,id])=>id);
 assert.deepEqual(fieldIds,trapVoltageFieldIds);
 assert.equal(fieldIds.length,64);
 assert.equal(new Set(fieldIds).size,64);
 const voltages=Object.fromEntries(fieldIds.map((id,index)=>[id,index%4===0?null:index%4===1?0:index%4===2?-12.345:67.89]));
 const preset={name:'N'.repeat(40),description:'D'.repeat(256),voltages};
 assert.deepEqual(validateTrapPreset(preset),preset);
 for(const change of [{name:''},{name:'   '},{name:'X'.repeat(41)},{description:'X'.repeat(257)},{description:null}]){
  assert.throws(()=>validateTrapPreset({...preset,...change}));
 }
 const missing={...voltages};
 delete missing[fieldIds[0]];
 for(const value of [missing,{...voltages,unknown:1},{...voltages,[fieldIds[0]]:Infinity},{...voltages,[fieldIds[0]]:'1.5'}]){
  assert.throws(()=>validateTrapPreset({...preset,voltages:value}));
 }
});

test('Trap Voltages preset API persists, validates, loads and deletes only with confirmation',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-trap-presets-'));
 const presetFile=join(dir,'trap-presets.json');
 let calls=0;
 const newApp=()=>createApp({settingsFile:join(dir,'settings.json'),trapPresetsFile:presetFile,live:true,transport:async()=>{calls++;throw Error('Unexpected hardware access');}});
 const voltages=Object.fromEntries(trapVoltageFieldIds.map((id,index)=>[id,index%4===0?null:index%4===1?0:index%4===2?-12.345:67.89]));
 const first={name:'Analyte reference test',description:'Preset for a test.\nSecond line.',voltages};
 const second={name:'Reference variation',description:'',voltages:{...voltages,[trapVoltageFieldIds[0]]:11.23}};
 async function client(server){
  const handler=server.listeners('request')[0];
  const request=async(url,body,token)=>{
   const response={};
   await handler({
    method:body===undefined?'GET':'POST',url,
    headers:{host:'localhost',...(token?{'x-mrtof-token':token}:{}),...(body===undefined?{}:{'content-type':'application/json'})},
    async *[Symbol.asyncIterator](){if(body!==undefined)yield JSON.stringify(body);},
   },{
    writeHead(status,headers){response.status=status;response.headers=headers;},
    end(body){response.body=JSON.parse(body);},
   });
   return response;
  };
  const {body:{token}}=await request('/api/session');
  return {request,api:(path='',body)=>request('/api/trap-presets'+path,body,token)};
 }
 try{
  let {request,api}=await client(newApp());
  assert.equal((await request('/api/trap-presets')).status,403);
  assert.equal((await request('/api/trap-presets',first)).status,403);
  assert.deepEqual((await api()).body,{presets:[]});
  const invalid=await api('',{...first,name:'X'.repeat(41)});
  assert.equal(invalid.status,400);
  const [a,b]=await Promise.all([api('',first),api('',second)]);
  assert.equal(a.status,201);
  assert.equal(b.status,201);
  const idA=a.body.preset.id,idB=b.body.preset.id;
  assert.notEqual(idA,idB);
  assert.equal((await api('',{...first,name:first.name.toUpperCase()})).status,409);
  assert.equal((await api('',{...first,name:'Invalid voltage',voltages:{...voltages,[trapVoltageFieldIds[0]]:'bad'}})).status,400);
  assert.deepEqual((await api()).body.presets,[a.body.preset,b.body.preset]);
  const stored=JSON.parse(await readFile(presetFile,'utf8'));
  assert.equal(stored.version,1);
  assert.deepEqual(stored.presets,[{id:idA,...first},{id:idB,...second}]);
  // Reopen from disk with a new server/session, not an in-memory cache.
  ({api}=await client(newApp()));
  assert.deepEqual((await api('/load',{id:idA})).body.preset,{id:idA,...first});
  assert.deepEqual((await api('/load',{id:idB})).body.preset,{id:idB,...second});
  const replacement={...first,name:first.name.toUpperCase(),description:'Updated',voltages:second.voltages};
  assert.equal((await api('',{...replacement,overwriteId:idB})).status,409);
  assert.deepEqual((await api('/load',{id:idA})).body.preset,{id:idA,...first});
  const overwritten=await api('',{...replacement,overwriteId:idA});
  assert.equal(overwritten.body.preset.id,idA);
  assert.deepEqual((await api('/load',{id:idA})).body.preset,{id:idA,...replacement});
  assert.equal((await api('/delete',{id:idA,confirm:false})).status,400);
  assert.equal((await api()).body.presets.length,2);
  const deleted=await api('/delete',{id:idA,confirm:true});
  assert.equal(deleted.status,200);
  assert.deepEqual(deleted.body.presets,[b.body.preset]);
  assert.equal((await api('',{...replacement,overwriteId:idA})).status,409);
  assert.equal((await api('/load',{id:idA})).status,404);
  assert.equal((await api('/delete',{id:idA,confirm:true})).status,404);
  ({api}=await client(newApp()));
  assert.deepEqual((await api()).body.presets,[b.body.preset]);
  assert.deepEqual(JSON.parse(await readFile(presetFile,'utf8')).presets,[{id:idB,...second}]);
  await writeFile(presetFile,'corrupt data');
  assert.equal((await api()).status,500);
  assert.equal((await api('',first)).status,500);
  assert.equal(await readFile(presetFile,'utf8'),'corrupt data');
  assert.equal(calls,0);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('Trap Voltages DAC connection rows cover every applicable voltage field',()=>{
 assert.equal(trapDacRows.length,16);
 assert.deepEqual(trapDacRows.map(row=>row.id),[
  'analyte-shim','analyte-v3','analyte-v2','analyte-v1',
  'flat-f1','flat-f2','flat-f3','flat-f4','flat-f5','flat-f6','flat-f7','flat-rf-dc',
  'reference-v1','reference-v2','reference-v3','reference-shim',
 ]);
 assert.deepEqual(trapDacRows.flatMap(row=>Object.values(row.fields)).sort(),[...trapVoltageFieldIds].sort());
 for(const row of trapDacRows){
  const expected=row.trap==='analyte'?['acc-a','cool','xfer','thru']:row.trap==='flat'?['acc-a','acc-r','cool','thru']:['acc-r','cool','xfer','thru'];
  assert.deepEqual(Object.keys(row.fields),expected);
 }
 const connections=emptyTrapDacConnections();
 assert.deepEqual(validateTrapDacConnections(connections),connections);
 for(const row of trapDacRows){
  assert.equal(connections[row.id].dac,null);
  assert.deepEqual(Object.values(connections[row.id].channels),[null,null,null,null]);
 }
});
test('Trap Voltages DAC defaults match the legacy webserver electrode and phase labels',()=>{
 const defaults=defaultTrapDacConnections();
 assert.deepEqual(Object.fromEntries(Object.entries(defaults).map(([id,item])=>[id,item.dac])),{
  'analyte-shim':15,'analyte-v3':14,'analyte-v2':13,'analyte-v1':12,
  'flat-f1':0,'flat-f2':5,'flat-f3':4,'flat-f4':6,'flat-f5':3,'flat-f6':1,'flat-f7':2,'flat-rf-dc':7,
  'reference-v1':8,'reference-v2':9,'reference-v3':10,'reference-shim':11,
 });
 const channels={
  analyte:{'acc-a':2,cool:1,xfer:0,thru:3},
  flat:{'acc-a':0,'acc-r':2,cool:1,thru:3},
  reference:{'acc-r':2,cool:1,xfer:0,thru:3},
 };
 for(const row of trapDacRows)assert.deepEqual(defaults[row.id].channels,channels[row.trap]);
 assert.equal(defaults['flat-rf-dc'].dac,7);
 assert.deepEqual(validateTrapDacConnections(defaults),defaults);
 defaults['analyte-shim'].channels['acc-a']=null;
 assert.equal(defaultTrapDacConnections()['analyte-shim'].channels['acc-a'],2);
});
test('Trap Voltages DAC number stepping wraps from 0 to 15 and back',()=>{
 for(let value=0;value<16;value++){
  assert.equal(stepTrapDacNumber(value,1),(value+1)%16);
  assert.equal(stepTrapDacNumber(value,-1),(value+15)%16);
 }
 assert.equal(stepTrapDacNumber(null,1),0);
 assert.equal(stepTrapDacNumber(null,-1),15);
});
test('Trap Voltages DAC duplicate submissions identify only the previous assignments',()=>{
 const draft=emptyTrapDacConnections();
 draft['analyte-shim'].dac=0;
 draft['reference-shim'].dac=0;
 draft['flat-f1'].dac=15;
 assert.deepEqual(conflictingTrapDacAssignments(draft,'reference-shim'),[{id:'analyte-shim',phase:null}]);
 draft['analyte-shim'].dac=null;
 draft['reference-shim'].channels['acc-r']=2;
 draft['reference-shim'].channels.cool=2;
 draft['reference-shim'].channels.xfer=3;
 assert.deepEqual(conflictingTrapDacAssignments(draft,'reference-shim','cool'),[{id:'reference-shim',phase:'acc-r'}]);
 draft['reference-shim'].channels['acc-r']=null;
 assert.deepEqual(validateTrapDacConnections(draft),draft);
 assert.deepEqual(conflictingTrapDacAssignments(draft,'analyte-shim'),[]);
 const legacy=structuredClone(draft);
 legacy['analyte-shim'].dac=16;
 legacy['flat-f2'].dac=15;
 legacy['reference-shim'].channels.thru=2;
 assert.throws(()=>validateTrapDacConnections(legacy));
 const repaired=repairLegacyTrapDacConnections(legacy);
 assert.equal(repaired['analyte-shim'].dac,null);
 assert.equal(repaired['flat-f1'].dac,15);
 assert.equal(repaired['flat-f2'].dac,null);
 assert.equal(repaired['reference-shim'].channels.cool,2);
 assert.equal(repaired['reference-shim'].channels.thru,null);
 assert.equal(legacy['analyte-shim'].dac,16);
});
test('Trap Voltages DAC connections are validated and persist without hardware access',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-dac-connections-'));
 const settingsFile=join(dir,'settings.json');
 const baseline={preservedSetting:'keep this'};
 await writeFile(settingsFile,JSON.stringify(baseline));
 let calls=0;
 const newApp=()=>createApp({settingsFile,live:true,transport:async()=>{calls++;throw Error('Unexpected hardware access');}});
 async function client(server){
  const handler=server.listeners('request')[0];
  const request=async(url,body,token)=>{
   const response={};
   await handler({
    method:body===undefined?'GET':'POST',url,
    headers:{host:'localhost',...(token?{'x-mrtof-token':token}:{}),...(body===undefined?{}:{'content-type':'application/json'})},
    async *[Symbol.asyncIterator](){if(body!==undefined)yield JSON.stringify(body);},
   },{
    writeHead(status,headers){response.status=status;response.headers=headers;},
    end(body){response.body=JSON.parse(body);},
   });
   return response;
  };
  const {body:{token}}=await request('/api/session');
  return {request,api:body=>request('/api/trap-dac-connections',body,token)};
 }
 try{
  let {request,api}=await client(newApp());
  assert.equal((await request('/api/trap-dac-connections')).status,403);
  assert.equal((await request('/api/trap-dac-connections',{connections:emptyTrapDacConnections()})).status,403);
  assert.deepEqual((await api()).body.connections,defaultTrapDacConnections());
  assert.deepEqual(JSON.parse(await readFile(settingsFile,'utf8')),baseline);
  const connections=Object.fromEntries(trapDacRows.map((row,index)=>[row.id,{
   dac:index===0?null:index===1?0:index===2?15:index-1,
   channels:Object.fromEntries(Object.keys(row.fields).map((phase,n)=>[phase,index===0?null:n])),
  }]));
  assert.equal((await api({connections})).status,200);
  assert.deepEqual((await api()).body.connections,connections);
  assert.deepEqual(JSON.parse(await readFile(settingsFile,'utf8')),{...baseline,trapDacConnections:connections});
  const invalids=[
   {...connections,'analyte-shim':{...connections['analyte-shim'],dac:-1}},
   {...connections,'analyte-shim':{...connections['analyte-shim'],dac:1.5}},
   {...connections,'analyte-shim':{...connections['analyte-shim'],dac:16}},
   {...connections,'analyte-shim':{...connections['analyte-shim'],dac:0}},
   {...connections,'analyte-shim':{...connections['analyte-shim'],channels:{...connections['analyte-shim'].channels,'acc-a':0,cool:0}}},
   {...connections,'analyte-shim':{...connections['analyte-shim'],channels:{...connections['analyte-shim'].channels,'acc-a':4}}},
   {...connections,'analyte-shim':{...connections['analyte-shim'],channels:{...connections['analyte-shim'].channels,'acc-r':1}}},
   {...connections,'flat-f1':{...connections['flat-f1'],channels:{...connections['flat-f1'].channels,xfer:0}}},
   {},
  ];
  for(const bad of invalids)assert.equal((await api({connections:bad})).status,400);
  ({api}=await client(newApp()));
  assert.deepEqual((await api()).body.connections,connections);
  assert.equal(calls,0);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('Trap Voltages DAC protocol encodes binary R addresses and signed split replies',async()=>{
 const target={ip:'192.0.2.50',port:5001};
 const requests=[];
 function fakeConnect(chunks,finish='end'){
  return options=>{
   assert.deepEqual(options,{host:target.ip,port:target.port});
   const socket=new EventEmitter();
   socket.destroy=()=>socket.emit('close');
   socket.write=command=>{
    requests.push([...command]);
    queueMicrotask(()=>{
     for(const chunk of chunks)socket.emit('data',Buffer.from(chunk));
     if(finish)socket.emit(finish);
    });
   };
   queueMicrotask(()=>socket.emit('connect'));
   return socket;
  };
 }
 // -1048 hundredths = 0xfbe8; DAC 15/channel 3 = 0xf3.
 assert.equal(await readTrapDacChannel(target,15,3,{connect:fakeConnect([[0xfb],[0xe8]])}),-10.48);
 assert.equal(await readTrapDacChannel(target,0,0,{connect:fakeConnect([[0x0e,0x12]])}),36.02);
 assert.deepEqual(requests,[[0x52,0xf3],[0x52,0]]);
 await assert.rejects(readTrapDacChannel(target,2,1,{connect:fakeConnect([[0x00]])}),/incomplete reply/);
 await assert.rejects(readTrapDacChannel(target,2,1,{connect:fakeConnect([[0,1,2]])}),/exactly two/);
 await assert.rejects(readTrapDacChannel(target,2,1,{connect:fakeConnect([],null),timeoutMs:10}),/reply timed out/);
});
test('Trap Voltages DAC reads mapped channels sequentially and stops on first failure',async()=>{
 const target={ip:'192.0.2.50',port:5001};
 const connections=defaultTrapDacConnections();
 const plan=trapDacReadPlan(connections);
 assert.equal(plan.length,64);
 assert.equal(new Set(plan.map(({dac,channel})=>16*dac+channel)).size,64);
 assert.equal(plan.filter(({dac})=>dac===7).length,4);
 assert.deepEqual(plan.find(({fieldId})=>fieldId==='flat-cool-rf-dc'),{fieldId:'flat-cool-rf-dc',dac:7,channel:1});
 assert.deepEqual(plan.find(({fieldId})=>fieldId==='flat-acc-a-f1'),{fieldId:'flat-acc-a-f1',dac:0,channel:0});
 assert.deepEqual(plan.find(({fieldId})=>fieldId==='flat-acc-r-f2'),{fieldId:'flat-acc-r-f2',dac:5,channel:2});
 const calls=[];
 const progress=[];
 const readings=await readTrapDacSnapshot(target,connections,{onProgress:event=>progress.push(event),readChannel:async(t,dac,channel,options)=>{
  assert.deepEqual(t,target);
  assert(options.timeoutMs>0&&options.timeoutMs<=2500);
  calls.push([dac,channel]);
  return (16*dac+channel-128)/100;
 }});
 assert.deepEqual(calls,plan.map(({dac,channel})=>[dac,channel]));
 assert.deepEqual(progress,Array.from({length:64},(_,i)=>({completed:i+1,total:64})));
 assert.deepEqual(readings,Object.fromEntries(plan.map(({fieldId,dac,channel})=>[fieldId,(16*dac+channel-128)/100])));
 connections['flat-f1'].dac=null;
 connections['flat-f2'].channels.cool=null;
 assert.equal(trapDacReadPlan(connections).length,59);
 let count=0;
 progress.length=0;
 await assert.rejects(readTrapDacSnapshot(target,connections,{onProgress:event=>progress.push(event),readChannel:async()=>{if(++count===3)throw Error('offline');return 0;}}),/offline/);
 assert.equal(count,3);
 assert.deepEqual(progress,[{completed:1,total:59},{completed:2,total:59}]);
});
test('Trap Voltages DAC read API uses saved Preferences and mapping, not caller address',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-dac-read-'));
 const settingsFile=join(dir,'settings.json');
 const calls=[];
 const streams=[];
 const reader=async(target,connections)=>{
  calls.push({target,connections});
  return Object.fromEntries(trapDacReadPlan(connections).map(({fieldId,dac,channel})=>[fieldId,(16*dac+channel-128)/100]));
 };
 const create=(options={})=>createApp({settingsFile,live:true,trapDacReader:reader,...options});
 async function client(server){
  const handler=server.listeners('request')[0];
  const request=async(url,body,token)=>{
   const response={};
   await handler({
    method:body===undefined?'GET':'POST',url,
    headers:{host:'localhost',...(token?{'x-mrtof-token':token}:{}),...(body===undefined?{}:{'content-type':'application/json'})},
    async *[Symbol.asyncIterator](){if(body!==undefined)yield JSON.stringify(body);},
   },{
    writeHead(status,headers){response.status=status;response.headers=headers;},
    flushHeaders(){response.events=[];streams.push(response);},
    once(){},
    write(chunk){response.events.push(JSON.parse(chunk));},
    end(body){if(body!==undefined)response.body=JSON.parse(body);},
   });
   return response;
  };
  const {body:{token}}=await request('/api/session');
  return {request,read:body=>request('/api/trap-dac/read',body??{},token)};
 }
 try{
  await writeFile(settingsFile,JSON.stringify({devicePreferences:{dacIP:'',dacPort:''}}));
  let c=await client(create());
  assert.equal((await c.request('/api/trap-dac/read',{})).status,403);
  assert.deepEqual((await c.read()).body,{mode:'unconfigured'});
  assert.equal(calls.length,0);
  const prefs={dacIP:'192.0.2.50',dacPort:''};
  await writeFile(settingsFile,JSON.stringify({devicePreferences:prefs}));
  c=await client(create({live:false}));
  assert.deepEqual((await c.read()).body,{mode:'simulation'});
  assert.equal(calls.length,0);
  c=await client(create());
  const result=await c.read({ip:'192.0.2.99',port:1});
  assert.equal(result.status,200);
  assert.deepEqual(calls[0],{target:{ip:'192.0.2.50',port:5001},connections:defaultTrapDacConnections()});
  assert.equal(Object.keys(result.body.readings).length,64);
  assert.equal(result.body.readings['flat-acc-a-f1'],-1.28);
  assert.equal(result.body.unassigned,0);
  const mapping=defaultTrapDacConnections();
  mapping['flat-f1'].dac=null;
  mapping['flat-f2'].channels.cool=null;
  const legacyMapping=structuredClone(mapping);
  delete legacyMapping['flat-rf-dc'];
  const saved={devicePreferences:{...prefs,dacPort:'5101'},trapDacConnections:legacyMapping};
  await writeFile(settingsFile,JSON.stringify(saved));
  c=await client(create());
  const partial=await c.read();
  assert.equal(partial.status,200);
  assert.equal(partial.body.unassigned,5);
  assert.equal(Object.keys(partial.body.readings).length,59);
  assert.equal(Object.hasOwn(partial.body.readings,'flat-acc-a-f1'),false);
  assert.deepEqual(calls[1],{target:{ip:'192.0.2.50',port:5101},connections:mapping});
  assert.deepEqual(JSON.parse(await readFile(settingsFile,'utf8')),saved);
  // Both concurrent streams receive progress from the same sequential read.
  let finishRead;
  const gate=new Promise(r=>{finishRead=r;});
  let channelsRead=0;
  c=await client(create({trapDacReader:(target,connections,options)=>readTrapDacSnapshot(target,connections,{
   ...options,readChannel:async()=>{if(++channelsRead===3)await gate;return 1.23;},
  })}));
  const first=c.read({progress:true});
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(streams[0].events,[{completed:0,total:59},{completed:1,total:59},{completed:2,total:59}]);
  const second=c.read({progress:true});
  await new Promise(r=>setImmediate(r));
  assert.equal(channelsRead,3);
  assert.deepEqual(streams[1].events,[{completed:2,total:59}]);
  finishRead();
  const [firstResult,secondResult]=await Promise.all([first,second]);
  assert.equal(channelsRead,59);
  assert.match(firstResult.headers['Content-Type'],/application\/x-ndjson/);
  assert.deepEqual(firstResult.events.slice(0,-1),Array.from({length:60},(_,completed)=>({completed,total:59})));
  assert.deepEqual(firstResult.events.slice(2),secondResult.events);
  const final=firstResult.events.at(-1);
  assert.equal(final.done,true);
  assert.equal(final.unassigned,5);
  assert.equal(Object.keys(final.readings).length,59);
  channelsRead=0;
  c=await client(create({trapDacReader:(target,connections,options)=>readTrapDacSnapshot(target,connections,{
   ...options,readChannel:async()=>{if(++channelsRead===3)throw Error('offline');return 1.23;},
  })}));
  const failedStream=await c.read({progress:true});
  assert.deepEqual(failedStream.events.slice(0,-1),[{completed:0,total:59},{completed:1,total:59},{completed:2,total:59}]);
  assert.match(failedStream.events.at(-1).error,/offline/);
  assert.equal(Object.hasOwn(failedStream.events.at(-1),'readings'),false);
  c=await client(create({trapDacReader:async()=>{throw Error('connection refused');}}));
  const failed=await c.read();
  assert.equal(failed.status,502);
  assert.match(failed.body.error,/connection refused/);
  assert.equal(Object.hasOwn(failed.body,'readings'),false);
  await writeFile(settingsFile,JSON.stringify({...saved,trapDacConnections:emptyTrapDacConnections()}));
  c=await client(create());
  assert.deepEqual((await c.read()).body,{mode:'unassigned'});
  assert.equal(calls.length,2);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('Trap Voltages RF DC migration preserves old DAC mappings and preset values',async()=>{
 const defaults=defaultTrapDacConnections();
 const legacyMap=structuredClone(defaults);
 delete legacyMap['flat-rf-dc'];
 assert.deepEqual(restoreSavedTrapDacConnections(legacyMap),defaults);
 assert.throws(()=>validateTrapDacConnections(legacyMap));
 legacyMap['flat-f1'].dac=7;
 const restored=restoreSavedTrapDacConnections(legacyMap);
 assert.equal(restored['flat-f1'].dac,7);
 assert.equal(restored['flat-rf-dc'].dac,null);
 assert.equal(restored['flat-rf-dc'].channels.cool,1);
 assert.deepEqual(Object.fromEntries(Object.entries(restored).filter(([id])=>id!=='flat-rf-dc')),legacyMap);

 const dir=await mkdtemp(join(tmpdir(),'mrtof-legacy-trap-preset-'));
 const path=join(dir,'trap-presets.json');
 try{
  const legacyVoltages=Object.fromEntries(trapVoltageFieldIds.filter(id=>!id.endsWith('-rf-dc')).map(id=>[id,-1.23]));
  const legacy={id:'old-preset',name:'Old preset',description:'Before RF DC',voltages:legacyVoltages};
  const contents=JSON.stringify({version:1,presets:[legacy]});
  await writeFile(path,contents);
  const store=createTrapPresetStore(path);
  assert.deepEqual(await store.list(),[{id:legacy.id,name:legacy.name,description:legacy.description}]);
  const loaded=await store.load(legacy.id);
  assert.equal(Object.keys(loaded.voltages).length,64);
  for(const id of trapVoltageFieldIds)assert.equal(loaded.voltages[id],id.endsWith('-rf-dc')?null:-1.23);
  assert.equal(await readFile(path,'utf8'),contents);
  assert.throws(()=>validateTrapPreset(legacy));
  const newPreset=await store.save({name:'New preset',description:'',voltages:loaded.voltages});
  assert.deepEqual((await store.load(newPreset.id)).voltages,loaded.voltages);
  assert.deepEqual((await store.load(legacy.id)).voltages,loaded.voltages);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('Trap Voltages caret stepping uses the digit to the left, decimal tenths, or far-left right digit',()=>{
 const examples=[
  ['12.34',0,1,'22.34',0],
  ['12.34',1,1,'22.34',1],
  ['12.34',2,1,'13.34',2],
  ['12.34',3,1,'12.44',3],
  ['12.34',4,-1,'12.24',4],
  ['12.34',5,1,'12.35',5],
  ['-12.34',3,1,'-11.34',3],
  ['-12.34',0,-1,'-22.34',0],
  ['99.99',5,1,'100.00',6],
  ['-0.01',5,1,'0.00',4],
  ['0.00',4,-1,'-0.01',5],
  ['1.',2,1,'1.1',2],
 ];
 for(const [value,caret,direction,expected,expectedCaret] of examples){
  assert.deepEqual(stepTrapVoltageText(value,caret,direction),{value:expected,caret:expectedCaret});
 }
 assert.equal(parseTrapVoltageText(''),null);
 assert.equal(parseTrapVoltageText('-10.48'),-10.48);
 assert(Number.isNaN(parseTrapVoltageText('nonsense')));
 assert.equal(trapVoltageCounts(-327.68),-32768);
 assert.equal(trapVoltageCounts(327.67),32767);
 assert.equal(trapVoltageCounts(-10.48),-1048);
 for(const value of [327.68,-327.69,0.001,NaN,null,'1'])assert.throws(()=>trapVoltageCounts(value));
});
test('Trap Voltages DAC write protocol sends exactly W/address/signed hundredths and reads the same channel',async()=>{
 const target={ip:'192.0.2.50',port:5001};
 const commands=[];
 function fakeConnect({response=[],finish='end'}={}){
  return options=>{
   assert.deepEqual(options,{host:target.ip,port:target.port});
   const socket=new EventEmitter();
   socket.destroy=()=>socket.emit('close');
   socket.write=command=>{
    commands.push([...command]);
    queueMicrotask(()=>{
     if(response.length)socket.emit('data',Buffer.from(response));
     if(finish)socket.emit(finish);
    });
   };
   queueMicrotask(()=>socket.emit('connect'));
   return socket;
  };
 }
 await writeTrapDacChannel(target,7,2,-10.48,{connect:fakeConnect()});
 await writeTrapDacChannel(target,15,3,327.67,{connect:fakeConnect()});
 assert.deepEqual(commands,[[0x57,0x72,0xfb,0xe8],[0x57,0xf3,0x7f,0xff]]);
 await assert.rejects(writeTrapDacChannel(target,2,1,0.25,{connect:fakeConnect({response:[1]})}),/unexpected write response/);
 await assert.rejects(writeTrapDacChannel(target,2,1,0.25,{connect:fakeConnect({finish:null}),timeoutMs:10}),/write completion timed out/);
 const order=[];
 const result=await writeAndReadTrapDacChannel(target,7,2,4.52,{
  writeChannel:async(t,d,c,v)=>order.push(['write',t,d,c,v]),
  readChannel:async(t,d,c)=>{order.push(['read',t,d,c]);return 4.51;},
 });
 assert.deepEqual(order,[['write',target,7,2,4.52],['read',target,7,2]]);
 assert.deepEqual(result,{setpoint:4.52,readback:4.51});
 await assert.rejects(writeAndReadTrapDacChannel(target,7,2,4.52,{writeChannel:async()=>{},readChannel:async()=>{throw Error('offline');}}),/state is unverified/);
});
test('Trap Voltages write API uses saved mapping and endpoint, never writes during reads or simulation',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-trap-write-'));
 const settingsFile=join(dir,'settings.json');
 const calls=[];
 let release;
 const writer=async(target,dac,channel,voltage)=>{
  calls.push({target,dac,channel,voltage});
  if(release)await release.promise;
  return {setpoint:voltage,readback:voltage-0.01};
 };
 const create=(options={})=>createApp({settingsFile,live:true,trapDacWriter:writer,trapDacReader:async()=>{throw Error('Unexpected snapshot');},...options});
 async function client(server){
  const handler=server.listeners('request')[0];
  const request=async(url,body,token)=>{
   const response={};
   await handler({
    method:body===undefined?'GET':'POST',url,
    headers:{host:'localhost',...(token?{'x-mrtof-token':token}:{}),...(body===undefined?{}:{'content-type':'application/json'})},
    async *[Symbol.asyncIterator](){if(body!==undefined)yield JSON.stringify(body);},
   },{
    writeHead(status,headers){response.status=status;response.headers=headers;},
    end(body){response.body=JSON.parse(body);},
   });
   return response;
  };
  const {body:{token}}=await request('/api/session');
  return {request,api:(path,body)=>request('/api/'+path,body,token)};
 }
 const preferences={dacIP:'192.0.2.50',dacPort:'5101'};
 const mapping=defaultTrapDacConnections();
 const saved={devicePreferences:preferences,trapDacConnections:mapping};
 const field={fieldId:'flat-cool-rf-dc',voltage:-13.98};
 try{
  await writeFile(settingsFile,JSON.stringify(saved));
  let c=await client(create());
  assert.equal(calls.length,0);
  assert.equal((await c.request('/api/trap-dac/write',field)).status,403);
  for(const body of [{...field,voltage:0.001},{...field,voltage:500},{...field,fieldId:'invalid'}]){
   assert.equal((await c.api('trap-dac/write',body)).status,400);
  }
  const result=await c.api('trap-dac/write',{...field,ip:'192.0.2.99',port:1,dac:0,channel:0});
  assert.equal(result.status,200);
  assert.deepEqual(calls[0],{target:{ip:'192.0.2.50',port:5101},dac:7,channel:1,voltage:-13.98});
  assert.equal(result.body.setpoint,-13.98);
  assert.equal(result.body.readback,-13.99);
  assert.deepEqual(JSON.parse(await readFile(settingsFile,'utf8')),saved);
  c=await client(create({live:false}));
  assert.deepEqual((await c.api('trap-dac/write',field)).body,{mode:'simulation'});
  assert.equal(calls.length,1);
  c=await client(create());
  let complete;
  release={promise:new Promise(r=>{complete=r;})};
  const ongoing=c.api('trap-dac/write',field);
  await new Promise(r=>setImmediate(r));
  assert.equal((await c.api('trap-dac/write',field)).status,409);
  assert.equal((await c.api('trap-dac/read',{})).status,409);
  complete();
  assert.equal((await ongoing).status,200);
  release=null;
  const unmapped=structuredClone(mapping);
  unmapped['flat-rf-dc'].channels.cool=null;
  await writeFile(settingsFile,JSON.stringify({...saved,trapDacConnections:unmapped}));
  c=await client(create());
  assert.equal((await c.api('trap-dac/write',field)).status,400);
  assert.equal(calls.length,2);
  await writeFile(settingsFile,JSON.stringify(saved));
  c=await client(create({trapDacWriter:async()=>{throw Error('write may have reached device');}}));
  const failed=await c.api('trap-dac/write',field);
  assert.equal(failed.status,502);
  assert.match(failed.body.error,/write may have reached device/);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('Trap Voltages readback warning uses a 15 mV tolerance',()=>{
 for(const setpoint of [-25,0,25]){
  assert.equal(trapReadbackDiffers(setpoint,setpoint),false);
  for(const sign of [-1,1]){
   assert.equal(trapReadbackDiffers(setpoint+sign*0.01,setpoint),false);
   assert.equal(trapReadbackDiffers(setpoint+sign*0.02,setpoint),true);
  }
 }
});
test('Trap Voltages scale factor bounds and decimal voltage output',()=>{
 assert.equal(scaleTrapVoltageText('10.25',1.5),'15.38');
 assert.equal(scaleTrapVoltageText('-10.00',0.5),'-5.00');
 assert.equal(scaleTrapVoltageText('10.00',0),'0.00');
 assert.equal(scaleTrapVoltageText('10.00',2),'20.00');
 assert.equal(scaleTrapVoltageText('10.000',1),'10.000');
 assert.equal(scaleTrapVoltageText('',2),'');
 for(const factor of [-0.01,2.01,NaN])assert.throws(()=>scaleTrapVoltageText('10.00',factor));
 assert.throws(()=>scaleTrapVoltageText('200.00',2));
 assert.throws(()=>scaleTrapVoltageText('invalid',1));
});
test('Trap Voltages shift adds signed hundredths within DAC bounds and preserves blank fields',()=>{
 assert.equal(shiftTrapVoltageText('10.25',0.5),'10.75');
 assert.equal(shiftTrapVoltageText('-10.00',-0.5),'-10.50');
 assert.equal(shiftTrapVoltageText('-0.01',0.02),'0.01');
 assert.equal(shiftTrapVoltageText('0.01',0.02),'0.03');
 assert.equal(shiftTrapVoltageText('10.00',0),'10.00');
 assert.equal(shiftTrapVoltageText('326.67',1),'327.67');
 assert.equal(shiftTrapVoltageText('-326.68',-1),'-327.68');
 assert.equal(shiftTrapVoltageText('',1),'');
 for(const offset of [-1.01,1.01,0.001,NaN])assert.throws(()=>shiftTrapVoltageText('10.00',offset));
 assert.throws(()=>shiftTrapVoltageText('327.67',0.01));
 assert.throws(()=>shiftTrapVoltageText('-327.68',-0.01));
 assert.throws(()=>shiftTrapVoltageText('invalid',1));
});
test('Trap Voltages Set All validates every channel before writing and serializes the complete batch',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-trap-write-all-'));
 const settingsFile=join(dir,'settings.json');
 const mapping=defaultTrapDacConnections();
 const preferences={dacIP:'192.0.2.50',dacPort:'5101'};
 const saved={devicePreferences:preferences,trapDacConnections:mapping};
 const voltages=Object.fromEntries(trapVoltageFieldIds.map((id,i)=>[id,(i-32)/100]));
 const calls=[];
 const events=[];
 let release,failAt;
 const writer=async(target,dac,channel,voltage)=>{
  calls.push({target,dac,channel,voltage});
  if(release)await release;
  if(calls.length===failAt)throw Error('mock connection failure');
  return {setpoint:voltage,readback:voltage};
 };
 async function client(options={}){
  const handler=createApp({settingsFile,live:true,trapDacWriter:writer,...options}).listeners('request')[0];
  let token;
  async function request(url,body,authenticated=true){
   const response={};
   await handler({method:body===undefined?'GET':'POST',url,
    headers:{host:'localhost','content-type':'application/json',...(authenticated&&token?{'x-mrtof-token':token}:{})},
    async *[Symbol.asyncIterator](){if(body!==undefined)yield JSON.stringify(body);},
   },{
    writeHead(status,headers){response.status=status;response.headers=headers;},
    flushHeaders(){},
    write(chunk){events.push(JSON.parse(chunk));},
    end(body){if(body!==undefined)response.body=JSON.parse(body);},
   });
   return response;
  }
  token=(await request('/api/session')).body.token;
  return request;
 }
 const path='/api/trap-dac/write-all';
 try{
  await writeFile(settingsFile,JSON.stringify(saved));
  let request=await client();
  assert.equal((await request(path,{voltages},false)).status,403);
  for(const invalid of [
   {...voltages,[trapVoltageFieldIds.at(-1)]:0.001},
   {...voltages,[trapVoltageFieldIds.at(-1)]:null},
   {...voltages,[trapVoltageFieldIds.at(-1)]:500},
   {...voltages,unknown:1},
  ]){
   assert.equal((await request(path,{voltages:invalid})).status,400);
   assert.equal(calls.length,0);
  }
  let finish;
  release=new Promise(r=>{finish=r;});
  const pending=request(path,{voltages,progress:true});
  await new Promise(r=>setImmediate(r));
  assert.equal(calls.length,1);
  assert.deepEqual(events,[{completed:0,total:64}]);
  assert.equal((await request(path,{voltages})).status,409);
  assert.equal((await request('/api/trap-dac/read',{})).status,409);
  assert.equal((await request('/api/trap-dac/write',{fieldId:trapVoltageFieldIds[0],voltage:1})).status,409);
  assert.equal((await request('/api/trap-dac-connections',{connections:mapping})).status,409);
  assert.equal((await request('/api/device-preferences',{devicePreferences:preferences})).status,409);
  finish();
  const result=await pending;
  release=null;
  assert.equal(result.status,200);
  assert.match(result.headers['Content-Type'],/application\/x-ndjson/);
  assert.equal(events.at(-1).done,true);
  const plan=trapDacReadPlan(mapping);
  const completedEntries=plan.map(address=>({...address,setpoint:voltages[address.fieldId],readback:voltages[address.fieldId]}));
  assert.deepEqual(events.slice(0,-1),[{completed:0,total:64},...completedEntries.map((entry,i)=>({completed:i+1,total:64,entry}))]);
  assert.equal(events.at(-1).results.length,64);
  assert.deepEqual(calls,plan.map(({fieldId,dac,channel})=>({target:{ip:preferences.dacIP,port:5101},dac,channel,voltage:voltages[fieldId]})));
  for(const entry of events.at(-1).results)assert.equal(entry.setpoint,voltages[entry.fieldId]);
  calls.length=0;
  request=await client({live:false});
  assert.deepEqual((await request(path,{voltages})).body,{mode:'simulation'});
  assert.equal(calls.length,0);
  const unmapped=structuredClone(mapping);
  unmapped['flat-rf-dc'].channels.cool=null;
  await writeFile(settingsFile,JSON.stringify({...saved,trapDacConnections:unmapped}));
  request=await client();
  assert.equal((await request(path,{voltages})).status,400);
  assert.equal(calls.length,0);
  assert.equal((await request(path,{voltages:{...voltages,'flat-cool-rf-dc':null}})).body.results.length,63);
  calls.length=0;
  await writeFile(settingsFile,JSON.stringify(saved));
  request=await client();
  failAt=3;
  const failed=await request(path,{voltages});
  assert.equal(failed.status,502);
  assert.match(failed.body.error,/stopped after 2 of 64/);
  assert.match(failed.body.error,/partially updated/);
  assert.equal(calls.length,3);
  calls.length=0;
  events.length=0;
  const failedStream=await request(path,{voltages,progress:true});
  assert.equal(failedStream.status,200);
  assert.deepEqual(events.slice(0,-1),[{completed:0,total:64},...completedEntries.slice(0,2).map((entry,i)=>({completed:i+1,total:64,entry}))]);
  assert.match(events.at(-1).error,/stopped after 2 of 64/);
  assert.equal(calls.length,3);
  assert.deepEqual(JSON.parse(await readFile(settingsFile,'utf8')),saved);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('Trap Voltages Scale and Shift use Set All with progress and clear yellow per successful live channel',async(t)=>{
 function control(id,value=''){
  const handlers=new Map(),classes=new Set();
  return {id,value,disabled:false,hidden:id==='trapSetAll'||id==='trapSetAllProgress',validity:{valid:true},
   get valueAsNumber(){return Number(this.value);},
   classList:{toggle(name,on){if(on)classes.add(name);else classes.delete(name);},contains:name=>classes.has(name)},
   getAttribute:()=>id,
   addEventListener(name,fn){handlers.set(name,fn);},
   dispatchEvent(event){return handlers.get(event.type)?.(event);},
   click(){return handlers.get('click')?.();},
  };
 }
 const fields=trapVoltageFieldIds.map((id,i)=>control(id,(i+1).toFixed(2)));
 const controls=Object.fromEntries(['trapRead','trapReadStatus','trapScale','trapScaleFactor','trapShift','trapShiftOffset','trapSetAll','trapSetAllProgress','trapLoadPreset','trapDefineDac'].map(id=>[id,control(id)]));
 const panel=control('panel');
 panel.querySelectorAll=()=>fields;
 panel.querySelector=selector=>controls[selector.slice(1)];
 const requests=[];
 let mode='failure';
 let stream;
 const encoder=new TextEncoder();
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  if(url==='/api/session')return {ok:true,json:async()=>({token:'test'})};
  requests.push({url,body:JSON.parse(options.body)});
  if(mode==='failure')return {ok:false,json:async()=>({error:'mock failure'})};
  if(mode==='simulation')return {ok:true,json:async()=>({mode})};
  return new Response(new ReadableStream({start(controller){stream=controller;}}),{
   headers:{'Content-Type':'application/x-ndjson'},
  });
 });
 const oldWindow=globalThis.window,oldLocation=globalThis.location;
 let firstOpen;
 globalThis.window={addEventListener(name,handler){if(name==='hashchange')firstOpen=handler;}};
 globalThis.location={hash:'#timing-controls'};
 try{
  initializeTrapDacReadback(panel);
  const {trapScale,trapScaleFactor,trapShift,trapShiftOffset,trapSetAll,trapRead,trapReadStatus,trapSetAllProgress}=controls;
  assert.equal(trapSetAll.hidden,true);
  trapScaleFactor.value='0.5';
  trapScale.click();
  assert.equal(trapScaleFactor.value,'1.00');
  assert.equal(trapSetAll.hidden,false);
  assert.equal(fields[0].value,'0.50');
  assert(fields.every(input=>input.classList.contains('trap-voltage-dirty')));
  assert.equal(requests.length,0);
  await trapSetAll.click();
  assert.equal(trapSetAll.hidden,false);
  assert(fields.every(input=>input.classList.contains('trap-voltage-dirty')));
  assert.match(trapReadStatus.textContent,/mock failure/);
  assert.equal(trapSetAllProgress.hidden,true);
  mode='simulation';
  await trapSetAll.click();
  assert.equal(trapSetAll.hidden,false);
  assert(fields.every(input=>input.classList.contains('trap-voltage-dirty')));
  assert.equal(trapSetAllProgress.hidden,true);
  mode='live';
  let pending=trapSetAll.click();
  await new Promise(r=>setImmediate(r));
  assert.equal(trapSetAllProgress.hidden,false);
  assert.equal(trapSetAllProgress.max,64);
  assert.equal(trapSetAllProgress.value,0);
  const firstTwo=trapDacReadPlan(defaultTrapDacConnections()).slice(0,2).map(address=>({
   ...address,setpoint:requests.at(-1).body.voltages[address.fieldId],
   readback:requests.at(-1).body.voltages[address.fieldId],
  }));
  stream.enqueue(encoder.encode('{"completed":0,"total":64}\n'+JSON.stringify({completed:1,total:64,entry:firstTwo[0]})+'\n'));
  await new Promise(r=>setImmediate(r));
  assert.equal(trapSetAllProgress.value,1);
  assert.deepEqual(fields.filter(input=>!input.classList.contains('trap-voltage-dirty')).map(input=>input.id),[firstTwo[0].fieldId]);
  const nextLine=JSON.stringify({completed:2,total:64,entry:firstTwo[1]})+'\n';
  stream.enqueue(encoder.encode(nextLine.slice(0,20)));
  stream.enqueue(encoder.encode(nextLine.slice(20)));
  await new Promise(r=>setImmediate(r));
  assert.equal(trapSetAllProgress.value,2);
  assert.match(trapReadStatus.textContent,/2 \/ 64.*3%/);
  assert.deepEqual(fields.filter(input=>!input.classList.contains('trap-voltage-dirty')).map(input=>input.id),firstTwo.map(entry=>entry.fieldId));
  stream.close();
  await pending;
  assert.equal(trapSetAllProgress.hidden,true);
  assert.equal(trapSetAll.hidden,false);
  assert.match(trapReadStatus.textContent,/ended before completion/);
  assert.deepEqual(fields.filter(input=>!input.classList.contains('trap-voltage-dirty')).map(input=>input.id),firstTwo.map(entry=>entry.fieldId));
  pending=trapSetAll.click();
  await new Promise(r=>setImmediate(r));
  const results=Object.entries(requests.at(-1).body.voltages).map(([fieldId,setpoint])=>({fieldId,setpoint,readback:setpoint}));
  stream.enqueue(encoder.encode(JSON.stringify({completed:64,total:64})+'\n'+JSON.stringify({done:true,mode:'live',results})+'\n'));
  stream.close();
  await pending;
  assert.equal(requests.at(-1).url,'/api/trap-dac/write-all');
  assert.equal(requests.at(-1).body.progress,true);
  assert.deepEqual(requests.at(-1).body.voltages,Object.fromEntries(fields.map(input=>[input.id,Number(input.value)])));
  assert.equal(trapSetAll.hidden,true);
  assert.equal(trapSetAllProgress.hidden,true);
  assert(fields.every(input=>!input.classList.contains('trap-voltage-dirty')&&!input.disabled));
  // Shift reveals the same Set All button independently of Scale and does
  // not change any values if even the last entry cannot be shifted.
  const before=fields.map(input=>input.value);
  fields.at(-1).value='-327.68';
  trapShiftOffset.value='-0.25';
  trapShift.click();
  assert.deepEqual(fields.slice(0,-1).map(input=>input.value),before.slice(0,-1));
  assert.equal(fields.at(-1).value,'-327.68');
  assert.equal(trapSetAll.hidden,true);
  fields.at(-1).value=before.at(-1);
  const priorRequests=requests.length;
  trapShift.click();
  assert.equal(trapShiftOffset.value,'0.00');
  assert.deepEqual(fields.map(input=>input.value),before.map(value=>(Number(value)-0.25).toFixed(2)));
  assert(fields.every(input=>input.classList.contains('trap-voltage-dirty')));
  assert.equal(trapSetAll.hidden,false);
  assert.equal(requests.length,priorRequests);
  pending=trapSetAll.click();
  await new Promise(r=>setImmediate(r));
  assert.equal(trapShift.disabled,true);
  assert.equal(trapShiftOffset.disabled,true);
  assert.equal(trapSetAllProgress.hidden,false);
  const shiftedResults=Object.entries(requests.at(-1).body.voltages).map(([fieldId,setpoint])=>({fieldId,setpoint,readback:setpoint}));
  stream.enqueue(encoder.encode(shiftedResults.map((entry,i)=>JSON.stringify({completed:i+1,total:64,entry})).join('\n')+'\n'));
  await new Promise(r=>setImmediate(r));
  assert.equal(trapSetAllProgress.value,64);
  assert(fields.every(input=>!input.classList.contains('trap-voltage-dirty')));
  assert.equal(trapSetAll.hidden,false);
  stream.enqueue(encoder.encode(JSON.stringify({done:true,mode:'live',results:shiftedResults})+'\n'));
  stream.close();
  await pending;
  assert.equal(trapSetAll.hidden,true);
  assert.equal(trapSetAllProgress.hidden,true);
  assert.equal(trapShift.disabled,false);
  assert(fields.every(input=>!input.classList.contains('trap-voltage-dirty')&&!input.disabled));
  // The first automatic read and subsequent manual reads share the bar.
  const beforeRead=fields.map(input=>input.value);
  globalThis.location.hash='#trap-voltages';
  firstOpen();
  await new Promise(r=>setImmediate(r));
  assert.equal(requests.at(-1).url,'/api/trap-dac/read');
  assert.equal(requests.at(-1).body.progress,true);
  assert.equal(trapSetAllProgress.hidden,false);
  stream.enqueue(encoder.encode('{"completed":30,"total":60}\n'));
  await new Promise(r=>setImmediate(r));
  assert.equal(trapSetAllProgress.max,60);
  assert.equal(trapSetAllProgress.value,30);
  assert.match(trapReadStatus.textContent,/Read: 30 \/ 60.*50%/);
  assert.deepEqual(fields.map(input=>input.value),beforeRead);
  stream.enqueue(encoder.encode('{"error":"mock read failure"}\n'));
  stream.close();
  await new Promise(r=>setImmediate(r));
  assert.equal(trapSetAllProgress.hidden,true);
  assert.match(trapReadStatus.textContent,/mock read failure/);
  assert.deepEqual(fields.map(input=>input.value),beforeRead);
  pending=trapRead.click();
  await new Promise(r=>setImmediate(r));
  const readings=Object.fromEntries(fields.slice(0,60).map(input=>[input.id,-1.23]));
  stream.enqueue(encoder.encode(JSON.stringify({completed:60,total:60})+'\n'+JSON.stringify({done:true,mode:'live',readings,target:{ip:'192.0.2.50',port:5001}})+'\n'));
  stream.close();
  await pending;
  assert.equal(trapSetAllProgress.hidden,true);
  assert(fields.slice(0,60).every(input=>input.value==='-1.23'&&!input.classList.contains('trap-voltage-dirty')));
  assert.deepEqual(fields.slice(60).map(input=>input.value),beforeRead.slice(60));
  assert.match(trapReadStatus.textContent,/60 voltage fields updated/);
 }finally{
  if(oldWindow===undefined)delete globalThis.window;else globalThis.window=oldWindow;
  if(oldLocation===undefined)delete globalThis.location;else globalThis.location=oldLocation;
 }
});
const referenceTicks=seed.one_shot_ticks.slice();
referenceTicks.splice(50,2,10472054,10476054);
test('calculator matches legacy reference with BN2 in slots 50 and 51',()=>{
 assert.deepEqual(calculate(seed.parameters),referenceTicks);
});
test('word order, bounds, wrapping and invalid values',()=>{
 const ticks=seed.one_shot_ticks.slice();ticks[0]=0xffffffff;ticks[2]=0x12345678;
 assert.deepEqual(compile({ticks}).slice(4,6),[{address:4,value:0x5678},{address:5,value:0x1234}]);
 for(const bad of [NaN,Infinity,-1,4294967296,1.5,'2']){const t=ticks.slice();t[2]=bad;assert.throws(()=>compile({ticks:t}));}
 assert.throws(()=>compile({ticks:[1]}));ticks[2]=ticks[0];assert.throws(()=>compile({ticks}));
});
test('HTTP never contacts device except explicit actions; stage/read/activate gates',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-gates-'));
 let verificationFailure;
 const sent=[],mem=new Map();const server=createApp({settingsFile:join(dir,'settings.json'),live:true,transport:async(t,commands)=>{sent.push(...commands);if(commands[0][0]==='R'&&verificationFailure==='timeout')throw Error('read timeout');return commands.map(c=>{const a=parseInt(c.slice(1,3),16),old=mem.get(a)||0;if(c[0]==='W')mem.set(a,parseInt(c.slice(3),16));return c==='R00\r\n'&&verificationFailure==='mismatch'?old^1:old;});}});
 const port=await listen(server),base=`http://127.0.0.1:${port}`;
 try{
  const {token}=await(await fetch(base+'/api/session')).json();for(const path of ['/','/app.js','/calculator.js','/seed.json'])assert.equal((await fetch(base+path)).status,200);assert.deepEqual(sent,[]);
  const post=async(path,b)=>{const r=await fetch(base+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-MRTOF-Token':token},body:JSON.stringify({ip:'127.0.0.1',port:4001,...b})});return {status:r.status,...await r.json()};};
  assert.equal((await post('read',{})).status,400);assert.equal(sent.length,0);
  const parameters={...seed.parameters,BNon2:-8,BNwidth2:30,alignRF:true,vetoR:2,vetoT:4};
  for(const vetoT of [null,-1,parameters.M_Period]){
   assert.equal((await post('calculate',{parameters:{...parameters,vetoT}})).status,400);
  }
  assert.equal(sent.length,0);
  const candidate=await post('calculate',{parameters});
  assert.equal(candidate.status,200);
  const basic=calculate({...parameters,alignRF:false});
  assert.notEqual(candidate.ticks[30],basic[30]);
  assert.notEqual(candidate.ticks[40],basic[40]);
  assert.ok(Math.abs((candidate.ticks[38]-candidate.ticks[28])/200-parameters.FT1eje2FT2eje)<0.005001);
  const shuntingTicks=Math.trunc(parameters.rfoff2eje*200/parameters.FTrfclk);
  assert.equal(candidate.ticks[28]-candidate.ticks[31],shuntingTicks);
  assert.equal(candidate.ticks[38]-candidate.ticks[41],shuntingTicks);
  for(const [on,off] of [[30,31],[40,41]]){
   const cycles=(candidate.ticks[off]-candidate.ticks[on])*parameters.FTrfclk/200;
   assert.ok(Math.abs(cycles-Math.round(cycles))<=parameters.FTrfclk/200);
  }
  const vetoTicks=[
   candidate.ticks[28]-400,candidate.ticks[29]+800,
   candidate.ticks[38]-400,candidate.ticks[39]+800,
  ];
  assert.deepEqual(candidate.ticks.slice(52,56),vetoTicks);
  assert.deepEqual(calculate(seed.parameters).slice(52,56),[0,0,0,0]);
  const wrapped=calculate({...parameters,vetoR:candidate.ticks[28]/200+1});
  assert.equal(wrapped[52],wrapped[0]-200);
  assert.equal(candidate.ticks[50],candidate.ticks[38]-1600);
  assert.equal(candidate.ticks[51],candidate.ticks[50]+6000);
  assert.equal(Number(candidate.outputs.find(output=>output.name==='BN').value),0x1800000);
  const staged=await post('stage',{ticks:candidate.ticks,parameters,ack:true});assert.equal(staged.status,200);assert.equal(sent.length,128);assert(sent.every(c=>/^W[0-9A-F]{6}\r\n$/.test(c)));
  assert.deepEqual(vetoTicks.map((_,i)=>mem.get(104+i*2)+65536*mem.get(105+i*2)),vetoTicks);
  assert.equal((await post('activate',{id:staged.id,confirm:'ACTIVATE'})).status,400);assert.equal(sent.length,128);
  const read=await post('read',{explicitRead:true});assert.equal(read.verified,true);assert.equal(read.durations.vetoR,2);assert.equal(read.durations.vetoT,4);assert.equal(read.durations.BNon2,-8);assert.equal(read.durations.BNwidth2,30);assert.equal(read.durations.FTcool1,seed.parameters.FTcool1);assert.equal(sent.filter(c=>c[0]==='R').length,162);
  const ejectionTimes=async()=>(await (await fetch(base+'/api/session')).json()).mcsEjectionTimes;
  assert.equal(await ejectionTimes(),null);
  assert.equal((await post('activate',{id:read.id,confirm:'ACTIVATE',ip:'127.0.0.2'})).status,400);
  assert.equal((await post('activate',{id:read.id,confirm:'ACTIVATE'})).status,200);assert.equal(sent.at(-1),'Z00\r\n');
  assert.deepEqual(await ejectionTimes(),[(candidate.ticks[34]-candidate.ticks[28])/200,(candidate.ticks[44]-candidate.ticks[38])/200]);
  assert.equal((await post('activate',{id:read.id,confirm:'ACTIVATE'})).status,400);
  sent.length=0;
  const auto=await post('stage',{ticks:candidate.ticks,parameters,ack:true,verifyReadback:true});
  assert.equal(auto.status,200);
  assert.equal(auto.verified,true);
  assert.equal(sent.length,256);
  assert(sent.slice(0,128).every(c=>c[0]==='W'));
  assert.deepEqual(sent.slice(128),sent.slice(0,128).map(c=>`R${c.slice(1,3)}\r\n`));
  assert.equal((await post('activate',{id:auto.id,confirm:'ACTIVATE'})).status,200);

  for(const failure of ['mismatch','timeout']){
   verificationFailure=failure;
   const unverified=await post('stage',{ticks:candidate.ticks,parameters,ack:true,verifyReadback:true});
   assert.equal(unverified.status,200);
   assert.equal(unverified.verified,false);
   assert.match(unverified.verificationError,failure==='mismatch'?/register 00/:/timeout/);
   assert.equal((await post('activate',{id:unverified.id,confirm:'ACTIVATE'})).status,400);
  }
 }finally{await close(server);await rm(dir,{recursive:true});}
});
test('TCP buffers fragmented CR replies, handles old write values',async()=>{
 const got=[];const server=net.createServer(s=>{let b='';s.on('data',d=>{b+=d;let i;while((i=b.indexOf('\n'))>=0){got.push(b.slice(0,i+1));b=b.slice(i+1);s.write('AB');setTimeout(()=>s.write('CD\r'),5);}});});
 const port=await listen(server);try{assert.deepEqual(await exchange({ip:'127.0.0.1',port},['W001234\r\n','R00\r\n']),[0xabcd,0xabcd]);assert.equal(got.length,2);}finally{await close(server);}
});
for(const [label,respond]of [['malformed',s=>s.end('oops\r')],['EOF',s=>s.end()],['timeout',s=>{}]])test('TCP rejects '+label,async()=>{
 const sockets=[];const server=net.createServer(s=>{sockets.push(s);s.on('data',()=>respond(s));});const port=await listen(server);try{await assert.rejects(exchange({ip:'127.0.0.1',port},['R00\r\n'],{timeout:40}),error=>{assert.equal(error.details.target.port,port);assert.equal(error.details.connected,true);assert.equal(error.details.command,'R00');assert.equal(error.details.completed,0);assert.equal(error.code,{malformed:'INVALID_REPLY',EOF:'DEVICE_EOF',timeout:'DEVICE_TIMEOUT'}[label]);return true;});}finally{sockets.forEach(s=>s.destroy());await close(server);}
});
test('partial upload invalidates activation and does not retry',async()=>{
 let calls=0;const server=createApp({live:true,transport:async()=>{calls++;throw Error('partial write');}});const port=await listen(server);try{const base=`http://127.0.0.1:${port}`,{token}=await(await fetch(base+'/api/session')).json();const r=await fetch(base+'/api/stage',{method:'POST',headers:{'Content-Type':'application/json','X-MRTOF-Token':token},body:JSON.stringify({ip:'127.0.0.1',port:4001,ticks:seed.one_shot_ticks,ack:true,verifyReadback:true})});assert.equal(r.status,400);assert.equal(calls,1);}finally{await close(server);}
});
test('ported server calculates named timings without device traffic and saves parameters',async()=>{
 const {mkdtemp,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const dir=await mkdtemp(join(tmpdir(),'mrtof-test-'));const file=join(dir,'settings.json');let calls=0;const server=createApp({settingsFile:file,live:true,transport:async()=>{calls++;throw Error('Unexpected device access');}});const port=await listen(server);try{const base=`http://127.0.0.1:${port}`,{token}=await(await fetch(base+'/api/session')).json();const initial=await(await fetch(base+'/api/parameters')).json();assert.deepEqual(initial.ticks,referenceTicks);assert.equal(initial.timings.Period,80000);const parameters={...seed.parameters,FT1DTW:11};for(const path of ['calculate','save']){const r=await fetch(base+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-MRTOF-Token':token},body:JSON.stringify({parameters})});assert.equal(r.status,200);const data=await r.json();assert.deepEqual(data.ticks,calculate(parameters));}assert.deepEqual(JSON.parse(await readFile(file)).parameters,parameters);assert.equal(calls,0);const r=await fetch(base+'/api/calculate',{method:'POST',headers:{'Content-Type':'application/json','X-MRTOF-Token':token},body:JSON.stringify({parameters:{M_Period:1}})});assert.equal(r.status,400);}finally{await close(server);await rm(dir,{recursive:true});}
});
for(const chunks of [['\r08FF'],['\r','08','FF'],['08FF'],['\r08FF\r'],['\r','08','FF','\r'],['\r\n\r','08FF','\r','\n'],['08FF\r']])test('accept padded/fragmented hardware reply '+JSON.stringify(chunks),async()=>{
 const commands=[];const pending=new Set();const sockets=[];
 const server=net.createServer(s=>{sockets.push(s);let input='';s.on('data',d=>{input+=d.toString();let end;while((end=input.indexOf('\n'))>=0){commands.push(input.slice(0,end+1));input=input.slice(end+1);chunks.forEach((chunk,i)=>{const timer=setTimeout(()=>{pending.delete(timer);if(!s.destroyed)s.write(chunk);},i*5);pending.add(timer);});}});});
 const port=await listen(server);try{assert.deepEqual(await exchange({ip:'127.0.0.1',port},['R00\r\n','R01\r\n']),[0x08ff,0x08ff]);assert.deepEqual(commands,['R00\r\n','R01\r\n']);}finally{pending.forEach(clearTimeout);sockets.forEach(s=>s.destroy());await close(server);}
});
for(const reply of ['\rZZZZ\r','\r08FF1234\r','\r08FF\r1234\r','\r\n'.repeat(140)])test('reject padded invalid response '+JSON.stringify(reply.slice(0,25)),async()=>{
 const server=net.createServer(s=>s.on('data',()=>s.end(reply)));const port=await listen(server);try{await assert.rejects(exchange({ip:'127.0.0.1',port},['R00\r\n']),{code:'INVALID_REPLY'});}finally{await close(server);}
});
test('readback chart uses hardware timing words, masks and XOR without changing candidate',async()=>{
 const {chartFromReadback}=await import('../public/readback.js');const {addresses}=await import('../protocol.js');const words=Object.fromEntries(addresses.map(a=>[a,0]));
 const put=(a,v)=>{words[a]=v%65536;words[a+1]=Math.floor(v/65536);};
 put(0,0xf1234567);put(4,123456);put(132,0x80000001);put(134,42);put(198,0x8001);
 const original=JSON.stringify(seed.outputs);const chart=chartFromReadback(words,seed.outputs);
 assert.equal(chart.ticks[0],0xf1234567);assert.equal(chart.ticks[2],123456);assert.equal(chart.outputs[0].value,0x80000001);assert.equal(chart.outputs[1].value,42);assert.equal(chart.outputs[0].xorMask,1);assert.equal(chart.outputs[1].xorMask,0);assert.equal(chart.outputs[15].xorMask,1);assert.equal(JSON.stringify(seed.outputs),original);
 delete words[1];assert.throws(()=>chartFromReadback(words,seed.outputs),/readback word/);
});
test('BN2 can cross the period boundary and recover its effective timing',async()=>{
 const {durationsFromTicks}=await import('../public/durations.js');
 const ticks=calculate({...seed.parameters,BNon2:27630.52,BNwidth2:10});
 assert.deepEqual(ticks.slice(50,52),[15999000,1000]);
 assert.doesNotThrow(()=>compile({ticks}));
 const durations=durationsFromTicks(ticks);
 assert.equal(durations.BNon2,27630.52);
 assert.equal(durations.BNwidth2,10);
});

test('recover shared veto margins across cycle wrap and omit ambiguous windows',async()=>{
 const {durationsFromTicks}=await import('../public/durations.js');
 const parameters={...seed.parameters,vetoT:0};
 const basic=calculate(seed.parameters);
 parameters.vetoR=basic[28]/200+1;
 const ticks=calculate(parameters);
 assert.equal(ticks[52],ticks[0]-200);
 const recovered=durationsFromTicks(ticks);
 assert.equal(recovered.vetoR,parameters.vetoR);
 assert.equal(recovered.vetoT,0);
 for(const changed of [basic,ticks.map((tick,slot)=>slot===54?tick+1:tick),ticks.map((tick,slot)=>slot===53?ticks[28]-1:tick)]){
  assert.equal(durationsFromTicks(changed).vetoR,undefined);
  assert.equal(durationsFromTicks(changed).vetoT,undefined);
 }
});

test('reconstruct identifiable durations and leave ambiguous inputs absent',async()=>{
 const {durationsFromTicks}=await import('../public/durations.js');
 const actual=durationsFromTicks(seed.one_shot_ticks);
 const splitTicks=calculate({...seed.parameters,MTejeW2:258});
 assert.deepEqual(splitTicks.flatMap((tick,slot)=>tick===referenceTicks[slot]?[]:[slot]),[45]);
 const splitWidths=durationsFromTicks(splitTicks);
 assert.ok(Math.abs(splitWidths.MTejeW-seed.parameters.MTejeW)<=0.005);
 assert.ok(Math.abs(splitWidths.MTejeW2-258)<=0.005);
 assert.equal(actual.FTejeLead,seed.parameters.FTejeLead);
 const panelTicks=seed.one_shot_ticks.slice();
 for(const [slot,us] of [[0,49999.995],[9,6302],[11,11302],[21,31302],[23,36302],[28,10283],[38,35283]]){
  panelTicks[slot]=Math.round(us*200);
 }
 const measured=durationsFromTicks(panelTicks);
 assert.equal(measured.FTejeLead,1019);
 assert.equal(measured.FTcool1,5000);
 assert.equal(measured.FTcool2,5000);
 panelTicks[38]+=200;
 const mismatchLead=durationsFromTicks(panelTicks);
 assert.equal(mismatchLead.FTejeLead,undefined);
 assert.equal(mismatchLead.FTcool2,5000);
 for(const [name,value]of Object.entries(actual).filter(([name])=>!['fQTacc','fQTthru','rQTthru','FTthru1','FTthru2','shuntingDelay'].includes(name)))assert(Math.abs(value-seed.parameters[name])<=0.011,`${name}: ${value}`);
 for(const name of ['FTrfclk','rfoff2eje','rf2acc','BNon2','BNwidth2','Ma'])assert(!Object.hasOwn(actual,name),name);
 assert.equal(actual.FTthru1,32373.48);
 assert.equal(actual.FTthru2,31626.52);
 assert.equal(actual.shuntingDelay,0.455);
 assert.equal(actual.toffset,100);
 const wrongOffset=seed.one_shot_ticks.slice();
 wrongOffset[25]++;
 assert.equal(durationsFromTicks(wrongOffset).toffset,undefined);
 wrongOffset[25]--;
 wrongOffset[3]++;
 assert.equal(durationsFromTicks(wrongOffset).toffset,undefined);
 const mismatched=seed.one_shot_ticks.slice();
 mismatched[41]+=10;
 assert.equal(durationsFromTicks(mismatched).shuntingDelay,undefined);
 assert.equal(actual.rQTthru,58500);
 assert.equal(actual.fQTacc,13001);
 assert.equal(actual.fQTthru,58499);
 const wrapped=seed.one_shot_ticks.map((tick,i)=>i===0?tick:(tick+9000000)%seed.one_shot_ticks[0]);
 const wrappedDurations=durationsFromTicks(wrapped);
 for(const name of ['FTcool1','FTcool2','FTejeLead','FTthru1','FTthru2'])assert.equal(wrappedDurations[name],actual[name]);
 for(const prefix of ['fQT','rQT']){
  const names=['acc','cool','eje','thru'].map(phase=>prefix+phase);
  assert.equal(names.reduce((sum,name)=>sum+actual[name],0),actual.M_Period);
  for(const name of names)assert.equal(wrappedDurations[name],actual[name]);
 }
 assert.equal(actual.M_Period,80000);assert.equal(actual.MTinjW,200);assert.equal(actual.FT1eje2MTinj,-185.7);
 assert.deepEqual(durationsFromTicks(Array(64).fill(0)),{});
 const mismatch=seed.one_shot_ticks.slice();mismatch[39]+=200;assert(!Object.hasOwn(durationsFromTicks(mismatch),'FTejeW'));
});

test('BN2-veto API previews formula edges without staging or replacing basic parameters', async()=>{
 let deviceCalls=0;
 const dir=await mkdtemp(join(tmpdir(),'mrtof-bn2-preview-'));
 const server=createApp({live:true,settingsFile:join(dir,'settings.json'),
  transport:async()=>{deviceCalls++;throw Error('Unexpected device traffic');}});
 const port=await listen(server);
 try {
  const base=`http://127.0.0.1:${port}`;
  const {token}=await (await fetch(base+'/api/session')).json();
  const post=(route,body)=>fetch(base+'/api/'+route,{
   method:'POST',
   headers:{'Content-Type':'application/json','X-MRTOF-Token':token},
   body:JSON.stringify(body),
  });
  const parameters={...seed.parameters,MTejeW2:251,extra:[0,0,0,0,2,4]};
  const request={profile:'bn2-veto',parameters};
  const response=await post('calculate',request);
  assert.equal(response.status,200);
  const result=await response.json();
  assert.equal(result.stageable,false);
  assert.equal(result.clockMHz,200);
  assert.equal(result.ticks,undefined);
  assert.equal(result.fpgaPreview.ticks.length,60);
  assert.deepEqual(result.fpgaPreview.ticks.slice(50,56),[
   10472054,10476054,2397800,2399700,10472496,10474396,
  ]);
  assert.deepEqual(result.fpgaPreview.words.slice(0,2),[
   {address:0,value:9215},{address:1,value:244},
  ]);
  assert.equal(result.fpgaPreview.words.at(-1).address,119);
  assert.equal(result.diagnostics.rfEjection[0].deltaTicks,1417949);
  const {timings}=result;
  assert.equal(timings.FT_eje_on_1,11891);
  assert.equal(timings.FT_eje_on_2,52264.48);
  assert.ok(Math.abs(timings.FT_rf_off_1-11890.55)<1e-9);
  assert.ok(Math.abs(timings.FT_rf_on_1-4801.255)<1e-9);
  assert.equal(timings.veto_on_1,11889);
  assert.equal(timings.veto_off_2,52271.98);
  assert.equal(timings.DT_on_2,timings.FT_eje_on_2+parameters.FT2eje2DT2);
  assert.equal(timings.BN_on_2,timings.FT_eje_on_2+parameters.BNon2);
  assert.equal(timings.MT_eje_off_2,timings.MT_eje_on_2+parameters.MTejeW2);
  const alternateClock=await (await post('calculate',{...request,clockMHz:100})).json();
  assert.equal(alternateClock.clockMHz,100);
  assert.ok(Math.abs(alternateClock.timings.FT_rf_off_1-11890.55)<1e-9);
  assert.notEqual(alternateClock.timings.FT_rf_on_2,timings.FT_rf_on_2);
  assert.equal((await post('calculate',{...request,clockMHz:0})).status,400);
  assert.equal((await post('calculate',{...request,parameters:seed.parameters})).status,400);
  assert.equal((await post('save',request)).status,400);
  assert.equal((await post('stage',{...result,ticks:seed.one_shot_ticks,ip:'127.0.0.1',port:4001,ack:true})).status,400);
  const current=await (await fetch(base+'/api/parameters')).json();
  assert.deepEqual(current.parameters,seed.parameters);
  assert.equal(deviceCalls,0);
 } finally {
  await close(server);
  await rm(dir,{recursive:true,force:true});
 }
});


test('BN2-veto register conversion wraps offset edges and rounds halfway to even',()=>{
 const parameters={...seed.parameters,toffset:-1.25,extra:[0.0125,0.0175,0.0225,0.0275,2,4]};
 const {fpgaPreview,diagnostics}=previewBN2VetoRegisters(parameters);
 const {slots,ticks}=fpgaPreview;
 assert.equal(ticks[0],15999999);
 assert.equal(ticks[3],15999950); // 1 us edge minus 1.25 us, wrapped once
 assert.equal(ticks[12],15999750); // zero placeholder gets the offset before wrapping
 assert.deepEqual(slots.slice(50),[
  'BN_on_2','BN_off_2','veto_on_1','veto_off_1','veto_on_2','veto_off_2',
  'extra[0]','extra[1]','extra[2]','extra[3]',
 ]);
 assert.deepEqual(ticks.slice(56),[2,4,4,6]); // extra entries bypass offset and wrapping
 assert.equal(diagnostics.rfEjection[0].startTicks,960001);
 assert.equal(diagnostics.rfEjection[0].endTicks,2377950);
});


test('acknowledged FPGA writes preserve their exact parameters through restart',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-persistence-'));
 const settingsFile=join(dir,'settings.json');
 const servers=[];
 let failWrite=false;
 let deviceCalls=0;
 async function start(live){
  const server=createApp({live,settingsFile,transport:async(_,commands)=>{
   deviceCalls++;
   if(failWrite)throw Error('Partial write');
   return commands.map(()=>0);
  }});
  const base=`http://127.0.0.1:${await listen(server)}/api/`;
  servers.push(server);
  const {token}=await (await fetch(base+'session')).json();
  return {
   parameters:async()=>(await (await fetch(base+'parameters')).json()).parameters,
   restore:async()=>(await fetch(base+'parameters?restore=1')).json(),
   post:(route,body)=>fetch(base+route,{
    method:'POST',
    headers:{'Content-Type':'application/json','X-MRTOF-Token':token},
    body:JSON.stringify(body),
   }),
  };
 }
 const source={...seed.parameters,FTrfclk:4.25,FT1DTW:11.5};
 const draft={...source,FTrfclk:5,FT1DTW:12,MTejeW2:258,alignRF:true,vetoR:2,vetoT:4};
 const stage=(server,parameters,ticks=calculate(parameters))=>server.post('stage',{
  ip:'127.0.0.1',port:4001,ack:true,parameters,ticks,
 });
 try{
  const live=await start(true);
  const {MTejeW2,...legacy}=source;
  assert.deepEqual((await (await live.post('calculate',{parameters:legacy})).json()).parameters,source);
  assert.equal((await live.post('calculate',{parameters:draft})).status,200);
  assert.equal((await stage(live,source,calculate(draft))).status,400);
  assert.equal(deviceCalls,0);
  const acknowledged=await stage(live,source);
  assert.equal(acknowledged.status,200);
  assert.match((await acknowledged.json()).message,/saved for restart/);
  assert.deepEqual(JSON.parse(await readFile(settingsFile)).lastSentParameters,source);
  failWrite=true;
  assert.equal((await stage(live,draft)).status,400);
  assert.deepEqual(JSON.parse(await readFile(settingsFile)).parameters,source);
  const restarted=await start(true);
  assert.deepEqual(await restarted.parameters(),source);
  assert.equal(deviceCalls,2);

  const simulation=await start(false);
  assert.equal((await stage(simulation,draft)).status,200);
  assert.deepEqual(await (await start(false)).parameters(),draft);
  assert.deepEqual(await (await start(true)).parameters(),source);
  assert.equal(deviceCalls,2);

  assert.equal((await restarted.post('save',{parameters:draft})).status,200);
  assert.deepEqual(await (await start(true)).parameters(),draft);
  assert.deepEqual(JSON.parse(await readFile(settingsFile)).lastSentParameters,source);
  const edited={...draft,FT1DTW:14};
  await restarted.post('calculate',{parameters:edited});
  assert.equal((await restarted.post('rf-wait',{rf2acc:null})).status,400);
  assert.equal((await restarted.post('rf-wait',{rf2acc:85.5})).status,200);
  assert.deepEqual(await restarted.parameters(),{...edited,rf2acc:85.5});
  assert.deepEqual(await (await start(true)).parameters(),{...draft,rf2acc:85.5});
  assert.deepEqual(JSON.parse(await readFile(settingsFile)).lastSentParameters,source);
  const restore=await (await start(true)).restore();
  assert.deepEqual(restore.parameters,source);
  assert.equal(restore.localRfWait,85.5);
  assert.equal(restore.restoredSent,true);
  assert.ok(restore.lastSentAt>0);
  assert.equal(deviceCalls,2);
 }finally{
  await Promise.all(servers.map(close));
  await rm(dir,{recursive:true});
 }
});

test('Timing Controls save individual defaults across restart without contacting the FPGA',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-timing-defaults-'));
 const settingsFile=join(dir,'settings.json');
 const servers=[];
 let deviceCalls=0;
 async function start(live){
  const server=createApp({live,settingsFile,transport:async()=>{deviceCalls++;}});
  servers.push(server);
  const base=`http://127.0.0.1:${await listen(server)}/api/`;
  const {token}=await (await fetch(base+'session')).json();
  return {
   load:async route=>(await fetch(base+route)).json(),
   save:(name,value)=>fetch(base+'timing-default',{
    method:'POST',headers:{'Content-Type':'application/json','X-MRTOF-Token':token},
    body:JSON.stringify({name,value}),
   }),
  };
 }
 try{
  const live=await start(true);
  assert.deepEqual((await live.load('parameters?restore=1')).timingDefaults,{});
  const submitted={FT1DTW:12.123,shuntingDelay:0.377,toffset:-0.013,FTrfclk:4.253,alignRF:false,vetoR:null};
  const edits={...submitted,FT1DTW:12.125,shuntingDelay:0.375,toffset:-0.015};
  for(const [name,value] of Object.entries(submitted)){
   const result=await live.save(name,value);
   assert.equal(result.status,200);
   assert.deepEqual(await result.json(),{name,value:edits[name]});
  }
  assert.equal((await live.save('FT1DTW',null)).status,400);
  assert.equal((await live.save('shuntingCycles',12)).status,400);
  assert.deepEqual(JSON.parse(await readFile(settingsFile)).timingDefaults,edits);
  const restarted=await start(true);
  for(const route of ['parameters','parameters?restore=1']){
   const loaded=await restarted.load(route);
   assert.deepEqual(loaded.timingDefaults,edits);
   assert.deepEqual(loaded.parameters,seed.parameters);
  }
  assert.deepEqual((await (await start(false)).load('parameters')).timingDefaults,{});
  assert.equal(deviceCalls,0);
 }finally{
  await Promise.all(servers.map(close));
  await rm(dir,{recursive:true});
 }
});

test('KEK readback uses individual binary requests and the installed voltage scale',async()=>{
 const requests=[];
 const crate=net.createServer(socket=>{
  let request=Buffer.alloc(0);
  socket.on('data',chunk=>{
   request=Buffer.concat([request,chunk]);
   if(request.length<4)return;
   requests.push([...request]);
   const channel=request.readUInt16BE(2);
   const raw=request[1]===0x54 ? 300200+channel*1000 : channel===0 ? -312149 : 0;
   const frame=Buffer.alloc(4);
   frame.writeInt32BE(raw);
   socket.write(frame.subarray(0,2));
   setImmediate(()=>socket.end(frame.subarray(2)));
  });
 });
 const cratePort=await listen(crate);
 const liveServer=createApp({live:true});
 const simulationServer=createApp();
 try{
  for(const [server,live] of [[simulationServer,false],[liveServer,true]]){
   const base='http://127.0.0.1:'+await listen(server);
   const {token}=await(await fetch(base+'/api/session')).json();
   const post=(token,progress=false)=>fetch(base+'/api/hv/read',{
    method:'POST',
    headers:{'Content-Type':'application/json','X-MRTOF-Token':token},
    body:JSON.stringify({ip:'127.0.0.1',port:cratePort,progress}),
   });
   assert.equal((await post('invalid')).status,403);
   assert.equal(requests.length,0);
   const response=await post(token);
   assert.equal(response.status,200);
   const result=await response.json();
   if(!live){
    assert.equal(requests.length,0);
    assert.deepEqual(result,{mode:'simulation'});
    continue;
   }
   assert.equal(Object.keys(result.channels).length,16);
   assert.deepEqual(requests,Array.from({length:16},(_,i)=>[
    [0x52,0x56,0,i],
    [0x52,0x54,0,15-i],
   ]).flat());
   assert.equal(result.channels.injOpen.voltageV.toFixed(4),'-1460.0020');
   assert.equal(result.channels.injOpen.temperatureC,42);
   assert.deepEqual(result.channels.spare2,{voltageV:0,temperatureC:27});
   const stream=await post(token,true);
   assert.match(stream.headers.get('content-type'),/application\/x-ndjson/);
   const reader=stream.body.getReader();
   const first=await reader.read();
   assert.equal(first.done,false);
   const decoder=new TextDecoder();
   let streamed=decoder.decode(first.value,{stream:true});
   for(let chunk=await reader.read();!chunk.done;chunk=await reader.read()){
    streamed+=decoder.decode(chunk.value,{stream:true});
   }
   streamed+=decoder.decode();
   const events=streamed.trim().split('\n').map(line=>JSON.parse(line));
   assert.deepEqual(events.slice(0,-1),Object.entries(result.channels).map(([name,reading])=>({name,...reading})));
   assert.deepEqual(events.at(-1),{done:true});

  }
 }finally{
  await Promise.all([close(liveServer),close(simulationServer),close(crate)]);
 }
});

test('KEK temperature history starts at server startup without a voltage page request',async()=>{
 const requests=[];
 const crate=net.createServer(socket=>{
  let frame=Buffer.alloc(0);
  socket.on('data',chunk=>{
   frame=Buffer.concat([frame,chunk]);
   if(frame.length<4)return;
   requests.push([...frame]);
   const response=Buffer.alloc(4);
   response.writeInt32BE(300200+frame[3]*1000);
   socket.end(response);
  });
 });
 const dir=await mkdtemp(join(tmpdir(),'mrtof-temperature-history-'));
 const settingsFile=join(dir,'settings.json');
 const cratePort=await listen(crate);
 await writeFile(settingsFile,JSON.stringify({devicePreferences:{mrtofHvIP:'127.0.0.1',mrtofHvPort:String(cratePort)}}));
 const server=createApp({live:true,logTemperatures:true,settingsFile});
 try{
  const base='http://127.0.0.1:'+await listen(server);
  const {token}=await(await fetch(base+'/api/session')).json();
  const history=async(query='')=>(await fetch(base+'/api/hv/temperatures'+query,{
   headers:{'X-MRTOF-Token':token},
  })).json();
  let result;
  for(let attempt=0;attempt<50;attempt++){
   result=await history();
   if(result.samples.length)break;
   await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.deepEqual(requests,Array.from({length:16},(_,i)=>[0x52,0x54,0,15-i]));
  assert.equal(result.samples.length,1);
  assert.equal(result.samples[0].temperatures.injOpen,42);
  assert.equal(result.samples[0].temperatures.spare2,27);
  const query=new URLSearchParams({target:result.target,offset:result.next});
  assert.deepEqual((await history('?'+query)).samples,[]);
 }finally{
  await Promise.all([close(server),close(crate)]);
  await rm(dir,{recursive:true});
 }
});

test('KEK voltage Enter API sends one signed write and reads back the same channel after 500 ms',async()=>{
 const frames=[];
 const crate=net.createServer(socket=>{
  let frame=Buffer.alloc(0);
  socket.on('data',chunk=>{
   frame=Buffer.concat([frame,chunk]);
   if(frame.length<(frame[0]===0x57?7:4))return;
   frames.push({frame,time:performance.now()});
   if(frame[0]===0x57){
    socket.end();
   }else{
    const reading=Buffer.alloc(4);
    reading.writeInt32BE(-312149);
    socket.end(reading);
   }
  });
 });
 const cratePort=await listen(crate);
 const liveServer=createApp({live:true});
 const simulationServer=createApp();
 try{
  for(const [server,live] of [[simulationServer,false],[liveServer,true]]){
   const base='http://127.0.0.1:'+await listen(server);
   const {token}=await(await fetch(base+'/api/session')).json();
   const post=(channel,voltage)=>fetch(base+'/api/hv/write',{
    method:'POST',
    headers:{'Content-Type':'application/json','X-MRTOF-Token':token},
    body:JSON.stringify({ip:'127.0.0.1',port:cratePort,channel,voltage}),
   });
   assert.equal((await post('unknown',0)).status,400);
   assert.equal((await post('injOpen',21475)).status,400);
   assert.equal((await post('injOpen',null)).status,400);
   assert.equal(frames.length,0);
   const response=await post('injOpen',-1460.0022);
   assert.equal(response.status,200);
   const result=await response.json();
   if(!live){
    assert.deepEqual(result,{mode:'simulation'});
    assert.equal(frames.length,0);
    continue;
   }
   assert.equal(frames.length,2);
   assert.equal(frames[0].frame[0],0x57);
   assert.equal(frames[0].frame.readUInt16BE(1),0);
   assert.equal(frames[0].frame.readInt32BE(3),-146000220);
   assert.deepEqual([...frames[1].frame],[0x52,0x56,0,0]);
   assert.ok(frames[1].time-frames[0].time>=499);
   assert.equal(result.channel,'injOpen');
   assert.equal(result.voltageV.toFixed(4),'-1460.0020');
  }
 }finally{
  await Promise.all([close(liveServer),close(simulationServer),close(crate)]);
 }
});

for (const panel of ['mrtof','transfer']) test(panel+' presets persist separately and load without writing voltages',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-hv-presets-'));
 const settingsFile=join(dir,'settings.json');
 const trapPresetsFile=join(dir,'trap-presets.json');
 const mrtofPresetsFile=join(dir,'mrtof-presets.json');
 const transferPresetsFile=join(dir,'transfer-presets.json');
 const fields=panel==='transfer'
  ? ['eject-negative','eject-positive','h1','v1','h2','v2','accel-1','accel-2','accel-3','pdt-low','pdt-high']
  : ['injOpen','inj0','inj1','inj2','drift','lens','ej6','ej5','ej4','ej3','ej2','ej1','ej0','ejOpen','spare1','spare2'];
 const voltages=Object.fromEntries(fields.map((name,index)=>[name,index===0?-1460.0022:index===fields.length-1?null:0]));
 const preset={name:'Reference',description:'MRTOF reference voltages',voltages};
 async function request(server,method,url,body,token){
  const result={};
  await server.listeners('request')[0]({
   method,url,headers:{host:'localhost','x-mrtof-token':token,'content-type':'application/json'},
   async *[Symbol.asyncIterator](){if(body!==undefined)yield JSON.stringify(body);},
  },{
   writeHead(status){result.status=status;},
   end(data){result.body=JSON.parse(data);},
  });
  return result;
 }
 const newApp=()=>createApp({live:true,settingsFile,trapPresetsFile,mrtofPresetsFile,transferPresetsFile});
 try{
  let server=newApp();
  let {body:{token}}=await request(server,'GET','/api/session');
  const api=(method,path,body)=>request(server,method,'/api/'+panel+'-presets'+path,body,token);
  assert.equal((await api('POST','',{...preset,voltages:{...voltages,unknown:1}})).status,400);
  const saved=await api('POST','',preset);
  assert.equal(saved.status,201);
  const {id}=saved.body.preset;
  server=newApp();
  ({body:{token}}=await request(server,'GET','/api/session'));
  assert.deepEqual((await api('GET','')).body.presets,[saved.body.preset]);
  assert.deepEqual((await request(server,'GET','/api/trap-presets',undefined,token)).body.presets,[]);
  assert.deepEqual((await api('POST','/load',{id})).body.preset,{id,...preset});
  const updated={...preset,description:'Revised MRTOF preset'};
  assert.equal((await api('POST','',{...updated,overwriteId:id})).body.preset.id,id);
  assert.deepEqual((await api('POST','/load',{id})).body.preset,{id,...updated});
  assert.equal((await api('POST','/delete',{id,confirm:false})).status,400);
  assert.deepEqual((await api('POST','/delete',{id,confirm:true})).body.presets,[]);
 }finally{
  await rm(dir,{recursive:true});
 }
});
