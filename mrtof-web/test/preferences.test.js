import test from 'node:test';
import {afgConfiguration} from '../public/afg-status.js';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,realpath,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {createApp} from '../server.js';
import {createDeviceVersionController,stepSourcePort} from '../public/device-preferences.js';
import {coveringMount,parseLinuxMountInfo} from '../data-server-storage.js';
import {calculateAcquisition} from '../public/acquisition.js';
import {acquisitionNickname,nextRunFromMcsFilename,stepAcquisitionNumber} from '../public/acquisition-numbers.js';

const legacy={ip:'192.0.2.10',port:'4001',mrtofHvIP:'192.0.2.11',mrtofHvPort:'',
 dacIP:'192.0.2.12',dacPort:'5001',steererIP:'',steererPort:'',mcsIP:'192.0.2.13',mcsPort:''};
const defaults={fpgaVersion:'Wada',mrtofHvVersion:'Schury V1',dacVersion:'',steererVersion:'',
 mcsVersion:'MCS6',temperatureMonitorVersion:'',temperatureMonitorIP:'',temperatureMonitorPort:'',
 referenceAfgIP:'',flatAfgIP:'',analyteAfgIP:'',
 referenceAfgChannel:'1',flatAfgChannel:'1',analyteAfgChannel:'1',
 referenceAfgModel:'',flatAfgModel:'',analyteAfgModel:'',
 referenceAfgMaxVpp:'',flatAfgMaxVpp:'',analyteAfgMaxVpp:''};

async function client(settingsFile,options={}){
 const {socket,origin,...appOptions}=options;
 const handler=createApp({settingsFile,...appOptions}).listeners('request')[0];
 let token;
 async function request(url,body){
  const response={};
  await handler({method:body===undefined?'GET':'POST',url,socket,
   headers:{host:'localhost','content-type':'application/json',origin,...(token?{'x-mrtof-token':token}:{})},
   async *[Symbol.asyncIterator](){if(body!==undefined)yield JSON.stringify(body);}},
   {writeHead(status,headers){response.status=status;response.headers=headers;},
    end(bytes){response.text=String(bytes);if(url.startsWith('/api/'))response.body=JSON.parse(bytes);}});
  return response;
 }
 token=(await request('/api/session')).body.token;
 return request;
}

test('Preferences separates HV sources from the five universal devices with requested enabled and disabled versions',async()=>{
 const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
 const table=html.match(/<table class="device-fields">([\s\S]*?)<\/table>/)[1];
 assert.deepEqual([...table.matchAll(/<th scope="col">(.*?)<\/th>/g)].map(m=>m[1]),['Device','IP','Port','Version']);
 assert.deepEqual([...table.matchAll(/<th scope="row">(.*?)<\/th>/g)].map(m=>m[1]),
  ['FPGA','16-ch DAC','Steerer','MCS','Temperature Monitor']);
 function versions(id){
  const content=html.match(new RegExp('<select id="'+id+'"[^>]*>(.*?)</select>'))[1];
  return [...content.matchAll(/<option value="([^"]*)"([^>]*)>[^<]*<\/option>/g)]
   .map(m=>[m[1],!m[2].includes('disabled')]);
 }
 assert.deepEqual(versions('fpgaVersion'),[['Wada',true],['Pico',false]]);
 assert.deepEqual(versions('mrtofHvVersion'),[['Schury V1',true],['Schury V2',false],['Iseg NHR',true],['Iseg ...',false]]);
 for(const id of ['dacVersion','steererVersion'])
  assert.deepEqual(versions(id),[['',false],['100V',true],['140V',true],['200V',true],['350V',true]]);
 assert.deepEqual(versions('mcsVersion'),[['MCS6',true],['MCS8',false]]);
 assert.match(table,/<select id="temperatureMonitorVersion"[^>]* disabled>/);
 assert.match(table,/<input id="temperatureMonitorIP"/);
 assert.match(table,/<input id="temperatureMonitorPort"/);
 const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
 for(const id of Object.keys(defaults))assert.match(app,new RegExp(id+":'mrtof\\."+id+"'"));
});

test('each function generator offers the optional GW Instek model beside its IP',async()=>{
 const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
 const table=html.match(/<table class="device-fields function-generators"[^>]*>([\s\S]*?)<\/table>/)[1];
 assert.match(table,/<th scope="col">AFG Model<\/th>/);
 for(const trap of ['reference','flat','analyte']){
  const row=table.split('</tr>').find(row=>row.includes('id="'+trap+'AfgIP"'));
  assert.match(row,new RegExp('<select id="'+trap+'AfgChannel"[^>]* disabled><option value="1">1</option><option value="2">2</option></select>'));
  assert.match(row,new RegExp('<select id="'+trap+'AfgModel" aria-label="[^"]+"><option value="">—</option><option value="GW Instek AFG-30xx">GW Instek AFG-30xx</option></select>'));
 }
});

test('device preference versions migrate, persist, reject disabled choices and survive legacy clients',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-preferences-'));
 const settingsFile=join(dir,'settings.json');
 try{
  await writeFile(settingsFile,JSON.stringify({devicePreferences:legacy}));
  let request=await client(settingsFile);
  assert.deepEqual((await request('/api/session')).body.devicePreferences,{...legacy,...defaults});
  const submitted={...legacy,...defaults,dacVersion:'140V',steererVersion:'350V',
   temperatureMonitorIP:' 192.0.2.14 ',temperatureMonitorPort:' 8080 ',
   referenceAfgIP:'192.0.2.15',flatAfgIP:'192.0.2.16',analyteAfgIP:'192.0.2.17',
   flatAfgChannel:'2',flatAfgModel:'GW Instek AFG-30xx',flatAfgMaxVpp:'0.35'};
  const expected={...submitted,temperatureMonitorIP:'192.0.2.14',temperatureMonitorPort:'8080'};
  let response=await request('/api/device-preferences',{devicePreferences:submitted});
  assert.equal(response.status,200);
  assert.deepEqual(response.body.devicePreferences,expected);
  assert.deepEqual(JSON.parse(await readFile(settingsFile,'utf8')).devicePreferences,expected);
  for(const [field,value] of [['fpgaVersion','Pico'],['mrtofHvVersion','Schury V2'],['mrtofHvVersion','Iseg'],
   ['mcsVersion','MCS8'],['dacVersion','500V'],['steererVersion','other'],['temperatureMonitorVersion','V1'],['temperatureMonitorPort',1234],['flatAfgModel','unknown'],['flatAfgChannel','0'],['flatAfgMaxVpp','-1'],['flatAfgMaxVpp','Infinity']]){
   response=await request('/api/device-preferences',{devicePreferences:{...expected,[field]:value}});
   assert.equal(response.status,400,field+' '+value);
  }
  request=await client(settingsFile);
  assert.deepEqual((await request('/api/session')).body.devicePreferences,expected);
  response=await request('/api/device-preferences',{devicePreferences:{...legacy,port:'4002'}});
  assert.equal(response.status,200);
  assert.deepEqual(response.body.devicePreferences,{...expected,port:'4002'});
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('NAS credentials can only reach the helper through the loopback setup listener',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-nas-connect-'));
 try{
  const calls=[];
  const settingsFile=join(dir,'settings.json');
  const options={nasAdminPort:8082,nasConnector:async input=>{
   calls.push(input);
   return {mountPoint:'/mnt/mrtof-data'};
  }};
  const credentials={share:'//nas/data',username:'operator',password:'test-only',domain:''};
  for(const [socket,origin] of [
   [{localPort:8082,remoteAddress:'192.0.2.1'},'http://localhost'],
   [{localPort:8081,remoteAddress:'127.0.0.1'},'http://localhost'],
   [{localPort:8082,remoteAddress:'127.0.0.1'},'http://other.example'],
  ]){
   const request=await client(settingsFile,{...options,socket,origin});
   assert.equal((await request('/api/connect-nas',credentials)).status,403);
  }
  assert.equal(calls.length,0);
  const request=await client(settingsFile,{...options,
   socket:{localPort:8082,remoteAddress:'127.0.0.1'},origin:'http://localhost'});
  assert.equal((await request('/api/session')).body.nasConnectAvailable,true);
  assert.deepEqual((await request('/api/connect-nas',credentials)).body,{mountPoint:'/mnt/mrtof-data'});
  assert.deepEqual(calls,[credentials]);
  await assert.rejects(readFile(settingsFile),{code:'ENOENT'});
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('data server mount is validated on Node and used for plot PNGs',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-data-mount-'));
 const settingsFile=join(dir,'settings.json');
 const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG1sAAAAASUVORK5CYII=';
 try{
  let request=await client(settingsFile);
  await mkdir(join(dir,'runs'));
  const browse=await request('/api/data-server-mount',{mountPoint:dir,browse:true});
  assert.equal(browse.status,200);
  assert.deepEqual(browse.body.folders,[{name:'runs',path:join(await realpath(dir),'runs')}]);
  assert.equal(browse.body.writable,true);
  assert.equal((await request('/api/mcs/plot-png',{plot:'rate',png})).status,400);
  for(const mountPoint of ['relative',join(dir,'missing')]){
   assert.equal((await request('/api/data-server-mount',{mountPoint,checkOnly:true})).status,400);
  }
  assert.equal((await request('/api/data-server-mount',{mountPoint:dir,checkOnly:true})).status,200);
  assert.equal((await request('/api/session')).body.dataServerMountPoint,'');
  assert.equal((await request('/api/data-server-mount',{mountPoint:dir})).status,200);
  request=await client(settingsFile);
  assert.equal((await request('/api/session')).body.dataServerMountPoint,dir);
  for(const plot of ['spectrum','rate']){
   const saved=await request('/api/mcs/plot-png',{plot,png});
   assert.equal(saved.status,201);
   assert.equal(dirname(saved.body.path),await realpath(dir));
   assert.deepEqual(await readFile(saved.body.path),Buffer.from(png.split(',')[1],'base64'));
  }
  const stored=JSON.parse(await readFile(settingsFile,'utf8'));
  stored.dataServerFilesystem={source:'//nas/mrtof',target:dir,type:'cifs'};
  await writeFile(settingsFile,JSON.stringify(stored));
  request=await client(settingsFile);
  const disconnected=await request('/api/mcs/plot-png',{plot:'rate',png});
  assert.equal(disconnected.status,400);
  assert.match(disconnected.body.error,/filesystem is not mounted/);
  assert.equal((await request('/api/data-server-mount',{mountPoint:''})).status,200);
  assert.equal((await request('/api/mcs/plot-png',{plot:'rate',png})).status,400);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('Linux mount discovery finds the covering NAS and decodes escaped paths',()=>{
 const mounts=parseLinuxMountInfo('1 0 8:1 / / rw - ext4 /dev/root rw\n'+
  '2 1 0:42 / /mnt/lab\\040data rw - cifs //nas/data rw');
 assert.deepEqual(coveringMount(mounts,'/mnt/lab data/runs'),{
  source:'//nas/data',target:'/mnt/lab data',type:'cifs',
 });
 assert.equal(coveringMount(mounts,'/mnt/lab database').source,'/dev/root');
});

test('matching ions at the calibration lap count reproduce the measured TOF despite a stale zero-lap value',()=>{
 const ion={massToCharge:84.911241156};
 const result=calculateAcquisition({
  globalIon:ion,unknownIon:ion,referenceIon:ion,unknownCharge:1,referenceCharge:1,
  bValue:16.22235,laps:1035,referenceLaps:1035,referenceTime:16804.72798,noLapTime:15.1957,
  unknownPosition:0.5,referencePosition:0.5,t0:0.62,blind:1,binWidth:6.4,histogramWidth:20000,
 });
 assert.equal(result.unknownTime,16804.72798);
 assert.equal(result.referenceFlightTime,16804.72798);
});

test('acquisition scales both lap times and subtracts each relative TOF from its flight time',()=>{
 const setup={
  globalIon:{massToCharge:100},referenceIon:{massToCharge:25},unknownIon:{massToCharge:225},
  bValue:20,laps:30,noLapTime:20,referencePosition:0.2,unknownPosition:0.8,
  t0:0.62,blind:1,unknownCharge:1,referenceCharge:2,binWidth:6.4,histogramWidth:20000,
 };
 const result=calculateAcquisition(setup);
 assert.equal(result.referenceB,10);
 assert.equal(result.unknownB,30);
 assert.equal(result.referenceFlightTime,310);
 assert.equal(result.unknownTime,930);
 assert.equal(result.referenceRelativeTof,2);
 assert.equal(result.unknownRelativeTof,24);
 assert.equal(result.referenceOffset,308);
 assert.equal(result.unknownOffset,result.unknownTime-24);
 const firstTof=308;
 const lastTof=firstTof+19999*0.0064;
 const tofFactor=(310-0.62)/5;
 assert.ok(Math.abs(result.lowestMassToCharge-((firstTof-0.62)/tofFactor)**2)<1e-10);
 assert.ok(Math.abs(result.highestMassToCharge-((lastTof-0.62)/tofFactor)**2)<1e-10);
 const singleBin=calculateAcquisition({...setup,histogramWidth:1});
 assert.equal(singleBin.lowestMassToCharge,singleBin.highestMassToCharge);
 const noLaps=calculateAcquisition({...setup,laps:0});
 assert.equal(noLaps.referenceFlightTime,10);
 assert.equal(noLaps.unknownTime,30);
 assert.throws(()=>calculateAcquisition({...setup,referencePosition:0.19}),/Relative Position/);
 assert.throws(()=>calculateAcquisition({...setup,unknownPosition:0.81}),/Relative Position/);
 const atLimit=calculateAcquisition({...setup,blind:5});
 assert.equal(atLimit.edgeMarginAdjusted,true);
 assert.equal(atLimit.edgeMarginLimit,5);
 assert.equal(atLimit.effectiveEdgeMargin,4.5);
 assert.equal(atLimit.refLow,312.5);
 assert.equal(atLimit.refHigh,313.5);
 assert.equal(atLimit.lowerOffset,result.lowerOffset);
 assert.equal(atLimit.histogramSpan,result.histogramSpan);
 const shortLap=calculateAcquisition({...setup,bValue:1,blind:5});
 assert.equal(shortLap.effectiveEdgeMargin,0);
 assert.ok(shortLap.refHigh>shortLap.refLow);
});

test('arrow keys change the digit to the right of the caret, including signs and decimal edges',()=>{
 for(const [value,caret,direction,expected] of [
  ['123.45',1,1,'133.45'],
  ['123.45',3,-1,'123.35'],
  ['123.45',6,1,'123.46'],
  ['-123.45',0,1,'-023.45'],
  ['-123.45',1,-1,'-223.45'],
  ['12.',2,1,'12.1'],
  ['12.',3,1,'13.'],
  ['9.99',4,1,'10.00'],
  ['0.20',3,-1,'0.19'],
 ]){
  assert.equal(stepAcquisitionNumber(value,caret,direction).value,expected);
 }
});

test('individual acquisition defaults and the TAG assignment are validated and restored',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-acquisition-defaults-'));
 try{
  const settingsFile=join(dir,'settings.json');
  let request=await client(settingsFile);
  assert.deepEqual((await request('/api/session')).body.acquisitionDefaults,{});
  for(const [name,value] of [['laps',250],['unknownPosition',0.7],['run',0],['run',4],['bValue',16.2],['t0',0.25],['binWidth',3.2],['charge',3]]){
   assert.deepEqual((await request('/api/acquisition/default',{name,value})).body,{name,value});
  }
  for(const [name,value] of [['referencePosition',0.81],['run',-1],['laps',1.5],['bValue',null],['path',3],['binWidth',0.3],['unknownCharge',4],['referenceCharge',4],['charge',4]]){
   assert.equal((await request('/api/acquisition/default',{name,value})).status,400);
  }
  assert.deepEqual((await request('/api/acquisition/default',{name:'tag0Role',value:'reference'})).body,
   {name:'tag0Role',value:'reference'});
  assert.equal((await request('/api/acquisition/default',{name:'tag0Role',value:'other'})).status,400);
  request=await client(settingsFile);
  const saved=(await request('/api/session')).body;
  assert.deepEqual(saved.acquisitionDefaults,{laps:250,unknownPosition:0.7,run:4,t0:0.25,binWidth:3.2,tag0Role:'reference'});
  assert.deepEqual(saved.timingReference,{bValue:16.2,charge:3});
  const settings=JSON.parse(await readFile(settingsFile,'utf8'));
  await writeFile(settingsFile,JSON.stringify({...settings,acquisitionRunFolder:'expired'}));
  request=await client(settingsFile);
  assert.deepEqual((await request('/api/session')).body.acquisitionDefaults,{laps:250,unknownPosition:0.7,t0:0.25,binWidth:3.2,tag0Role:'reference'});
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('individual ion defaults require a NUBASE mass and are restored after restart',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-ion-defaults-'));
 try{
  const settingsFile=join(dir,'settings.json');
  const request=await client(settingsFile);
  const ions={unknownNuclide:'Cs133',referenceNuclide:'2C12:O16',ion:'Rb85'};
  for(const [name,value] of Object.entries(ions)){
   assert.deepEqual((await request('/api/acquisition/default',{name,value:' '+value+' '})).body,{name,value});
   for(const invalid of ['85Rb','Rb999','2C12+O16','']){
    assert.equal((await request('/api/acquisition/default',{name,value:invalid})).status,400);
   }
  }
  const restarted=await client(settingsFile);
  const saved=(await restarted('/api/session')).body;
  assert.deepEqual(saved.acquisitionDefaults,{unknownNuclide:ions.unknownNuclide,referenceNuclide:ions.referenceNuclide});
  assert.deepEqual(saved.timingReference,{ion:ions.ion});
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('standard timing reference validates NUBASE ions and survives a server restart',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-timing-reference-'));
 const settingsFile=join(dir,'settings.json');
 try{
  await writeFile(settingsFile,JSON.stringify({devicePreferences:legacy}));
  const request=await client(settingsFile);
  assert.equal((await request('/api/session')).body.timingReference,null);
  const timingReference={ion:'2C12:O16',charge:2,injectionCloseTime:15.25,bValue:16.216493,pdtTime:4.5};
  for(const charge of [1,3,2]){
   const submitted={...timingReference,charge};
   const saved=await request('/api/timing-reference',{timingReference:submitted});
   assert.equal(saved.status,200);
   assert.deepEqual(saved.body.timingReference,submitted);
  }
  for(const invalid of [{ion:'Rb999'},{charge:0},{charge:1.5},{charge:4},{pdtTime:null},
   {referenceLaps:-1},{referenceLaps:1.5},{referenceTime:null},{noLapTime:null}]){
   const response=await request('/api/timing-reference',{timingReference:{...timingReference,...invalid}});
   assert.equal(response.status,400);
  }
  const calibrated={...timingReference,referenceLaps:1000,referenceTime:16231.5156,noLapTime:15.0226};
  assert.deepEqual((await request('/api/timing-reference',{timingReference:calibrated})).body.timingReference,calibrated);
  assert.deepEqual((await request('/api/timing-reference',{timingReference})).body.timingReference,calibrated);
  const restarted=await client(settingsFile);
  const {devicePreferences,timingReference:restored}=(await restarted('/api/session')).body;
  assert.deepEqual(devicePreferences,{...legacy,...defaults});
  assert.deepEqual(restored,calibrated);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('scaled timing warning survives restart until a different Calibration TOF is saved',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-scaled-timing-'));
 const settingsFile=join(dir,'settings.json');
 try{
  const request=await client(settingsFile);
  const timingReference={ion:'Rb85',charge:2,injectionCloseTime:15,bValue:11,
   pdtTime:4,referenceLaps:1000,referenceTime:11015,noLapTime:15};
  const scaled=await request('/api/timing-reference',{timingReference,scaledFromReference:true});
  assert.equal(scaled.status,200);
  assert.equal(scaled.body.scaledTimingWarning,true);
  const restarted=await client(settingsFile);
  assert.equal((await restarted('/api/session')).body.scaledTimingWarning,true);
  const save=(name,value)=>restarted('/api/acquisition/default',{name,value});
  assert.equal((await save('bValue',11.1)).status,200);
  assert.equal((await save('referenceTime',null)).status,400);
  assert.equal((await save('referenceTime',11015)).body.scaledTimingWarning,true);
  assert.equal((await save('referenceTime',11016)).body.scaledTimingWarning,false);
  const restartedAfterSave=await client(settingsFile);
  const {scaledTimingWarning,timingReference:restored}=(await restartedAfterSave('/api/session')).body;
  assert.equal(scaledTimingWarning,false);
  assert.equal(restored.referenceTime,11016);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('individual confirmed version saves persist only that version, retaining connection settings',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-version-'));
 const settingsFile=join(dir,'settings.json');
 try{
  const original={...legacy,...defaults,dacVersion:'100V',steererVersion:'140V',temperatureMonitorIP:'192.0.2.14',temperatureMonitorPort:'8080'};
  await writeFile(settingsFile,JSON.stringify({afgChannelBase:1,devicePreferences:original}));
  const request=await client(settingsFile);
  const change={field:'dacVersion',value:'350V',confirmed:true};
  let response=await request('/api/device-preferences',{versionChange:change});
  assert.equal(response.status,200);
  const expected={...original,dacVersion:'350V'};
  assert.deepEqual(response.body.devicePreferences,expected);
  assert.deepEqual(JSON.parse(await readFile(settingsFile,'utf8')).devicePreferences,expected);
  for(const invalid of [{...change,confirmed:false},{...change,confirmed:undefined},
   {...change,field:'ip',value:'192.0.2.22'},{...change,field:'fpgaVersion',value:'Pico'},
   {...change,field:'temperatureMonitorVersion',value:''}]){
   response=await request('/api/device-preferences',{versionChange:invalid});
   assert.equal(response.status,400);
  }
  assert.deepEqual(JSON.parse(await readFile(settingsFile,'utf8')).devicePreferences,expected);
  response=await request('/api/device-preferences',{devicePreferences:{...legacy,port:'4002'}});
  assert.equal(response.status,200);
  assert.deepEqual(response.body.devicePreferences,{...expected,port:'4002'});
  assert.equal((await request('/device-preferences.js')).status,200);
  assert.equal((await (await client(settingsFile))('/api/session')).body.devicePreferences.dacVersion,'350V');
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('version dropdown confirmation cancels or immediately saves only the chosen field',async()=>{
 const element=value=>({value,events:{},addEventListener(name,fn){this.events[name]=fn;}});
 const dac=element('100V'),steerer=element('140V'),saveButton={},status={},requests=[],warnings=[];
 let accept=false,fail=false,finish;
 const controller=createDeviceVersionController({
  fields:{dacVersion:{element:dac,label:'16-ch DAC'},steererVersion:{element:steerer,label:'Steerer'}},
  saveButton,status,confirmChange(message){warnings.push(message);return accept;},
  async request(path,body){
   requests.push({path,body});
   if(fail)throw Error('mock save failure');
   await new Promise(resolve=>{finish=resolve;});
   return {devicePreferences:{dacVersion:body.versionChange.value,steererVersion:'140V',ip:'unchanged'}};
  }
 });
 dac.value='350V';await dac.events.change();
 assert.equal(dac.value,'100V');assert.equal(requests.length,0);
 assert.match(warnings[0],/16-ch DAC version from 100V to 350V/);
 assert.match(warnings[0],/unforeseen errors and possible damage to the equipment/);
 accept=true;dac.value='350V';
 const pending=dac.events.change();
 assert.equal(saveButton.disabled,true);assert.equal(steerer.disabled,true);
 assert.deepEqual(requests,[{path:'device-preferences',body:{versionChange:{field:'dacVersion',value:'350V',confirmed:true}}}]);
 finish();await pending;
 assert.equal(dac.value,'350V');assert.equal(saveButton.disabled,false);
 assert.match(status.textContent,/saved on the server/);
 fail=true;dac.value='200V';await dac.events.change();
 assert.equal(dac.value,'350V');assert.match(status.textContent,/mock save failure/);
 controller.synchronize({dacVersion:'140V'});
 assert.equal(dac.value,'140V');
});

test('default acquisition nicknames replace all molecular separators', () => {
  assert.equal(acquisitionNickname('2C12:O16', 100), '2C12-O16@100');
  assert.equal(acquisitionNickname('C12;O16;H1', 50), 'C12-O16-H1@50');
  assert.equal(acquisitionNickname('Rb85', 100), 'Rb85@100');
});

test('MCS startup advances the trailing run number by one', () => {
  assert.equal(nextRunFromMcsFilename('sample_0'), 1);
  assert.equal(nextRunFromMcsFilename('h:\\runs\\Rb85@100_007.mpa'), 8);
  assert.equal(nextRunFromMcsFilename('test_2_999.LST'), 1000);
  for (const name of [undefined, '', 'sample_1000.mpa', 'sample_-1', 'sample_2.5', 'sample_1_extra', 'sample42']) {
    assert.equal(nextRunFromMcsFilename(name), undefined);
  }
});

test('AFG reads require an explicit live request and use saved limits, models and addresses',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-afg-'));
 const file=join(dir,'settings.json');
 const calls=[];
 const afgReader=async target=>{
  calls.push(target);
  if(target.ip==='192.0.2.3')throw Error('Offline');
  return {amplitude:.4,amplitudeUnit:target.ip==='192.0.2.1'?'VPP':'VRMS'};
 };
 const model='GW Instek AFG-30xx';
 try{
  await writeFile(file,JSON.stringify({devicePreferences:{
   referenceAfgModel:model,referenceAfgChannel:'0',referenceAfgIP:'192.0.2.1',referenceAfgMaxVpp:'0.3',
   flatAfgModel:model,flatAfgChannel:'1',flatAfgIP:'192.0.2.2',flatAfgMaxVpp:'1',
   analyteAfgModel:model,analyteAfgIP:'192.0.2.3',
  }}));
  const path='/api/afg/read';
  const sim=await client(file,{afgReader});
  assert.equal((await sim(path,{explicitRead:true})).body.mode,'simulation');
  const request=await client(file,{afgReader,live:true});
  assert.equal((await request(path,{})).status,400);
  assert.equal(calls.length,0);
  const {readings}= (await request(path,{explicitRead:true,ip:'192.0.2.9',referenceAfgMaxVpp:'10'})).body;
  assert.deepEqual(calls,[1,2,3].map(n=>({ip:'192.0.2.'+n,model,channel:n===2?2:1})));
  assert.match(readings.reference.warning,/Exceeds 0.3/);
  assert.match(readings.flat.warning,/Cannot compare/);
  assert.equal(readings.analyte.error,'Offline');
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('phase API targets saved flat channel only and rejects stale, invalid and simulated writes',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-phase-'));
 try{
  const file=join(dir,'settings.json');
  const prefs={flatAfgIP:'192.0.2.1',flatAfgModel:'GW Instek AFG-30xx',flatAfgChannel:'2'};
  await writeFile(file,JSON.stringify({afgChannelBase:1,devicePreferences:prefs}));
  const calls=[];
  const afgPhaseWriter=async(target,phaseDeg)=>{calls.push({target,phaseDeg});return {phaseDeg};};
  const path='/api/afg/phase';
  const request=await client(file,{live:true,afgPhaseWriter});
  const configuration=afgConfiguration((await request('/api/session')).body.devicePreferences);
  const sim=await client(file,{afgPhaseWriter});
  assert.equal((await sim(path,{configuration,phaseDeg:90})).body.mode,'simulation');
  for(const phaseDeg of [null,'5',361,-360.01])assert.equal((await request(path,{configuration,phaseDeg})).status,400);
  assert.equal((await request(path,{configuration:'old',phaseDeg:90})).status,409);
  assert.equal(calls.length,0);
  const result=await request(path,{configuration,phaseDeg:0,ip:'192.0.2.99',channel:1});
  assert.equal(result.body.readings.flat.phaseDeg,0);
  assert.deepEqual(calls,[{target:{ip:prefs.flatAfgIP,model:prefs.flatAfgModel,channel:2},phaseDeg:0}]);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('HV port stepping respects caret and TCP limits',()=>{
 assert.deepEqual(stepSourcePort('5001',2,1),{value:'5101',caret:2});
 assert.equal(stepSourcePort('65535',5,1).value,'65535');
 assert.equal(stepSourcePort('1',1,-1).value,'1');
});

test('HV source identity survives rename, restart and removal without redirecting the crate',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'hv-source-'));
 const file=join(dir,'settings.json');
 try{
  let request=await client(file);
  const save=hvSources=>request('/api/device-preferences',{devicePreferences:{...legacy,hvSources}});
  const main={id:'mrtof',name:'Mirrors',ip:legacy.mrtofHvIP,port:'',version:'Schury V1'};
  const other={...main,id:'second',name:'PDT',ip:'192.0.2.22',port:'5001'};
  assert.equal((await save([main,other])).status,200);
  request=await client(file);
  const prefs=(await request('/api/session')).body.devicePreferences;
  assert.deepEqual(prefs.hvSources,[main,other]);
  assert.equal(prefs.mrtofHvIP,main.ip);
  for(const invalid of [{name:'mirrors'},{id:'mrtof'},{version:'Iseg'},{port:'65536'},{ip:'invalid'}])
   assert.equal((await save([main,{...other,...invalid}])).status,400);
  assert.equal((await save([other])).body.devicePreferences.mrtofHvIP,'');
  assert.equal((await save([])).status,400);
  assert.deepEqual((await (await client(file))('/api/session')).body.devicePreferences.hvSources,[other]);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('NHR reads use the saved bridge and block Schury operations',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'hv-nhr-'));
 const calls=[];
 try{
  const request=await client(join(dir,'settings.json'),{live:true,nhrReader:async target=>{
   calls.push(target);
   return {identity:'iseg,NR4260r',volts:[1,2,3,4]};
  }});
  const source={id:'mrtof',name:'Bridge',ip:'127.0.0.1',port:'',version:'Iseg NHR'};
  const saved=await request('/api/device-preferences',{devicePreferences:{...legacy,hvSources:[source]}});
  assert.equal(saved.body.devicePreferences.mrtofHvVersion,'Iseg NHR');
  for(const path of ['calibration','read','write'])assert.equal((await request('/api/hv/'+path,{})).status,409);
  assert.equal((await request('/api/hv/nhr-read',{source:{...source,port:'5001'}})).status,400);
  assert.equal((await request('/api/hv/nhr-read',{source})).status,200);
  assert.deepEqual(calls,[{ip:source.ip,port:5002}]);
 }finally{await rm(dir,{recursive:true,force:true});}
});
