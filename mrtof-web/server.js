import {readNhr} from './nhr.js';
import {isIPv4} from 'node:net';
import {liveScanDevices,simulatedScanDevices} from './scan-devices.js';
import {createScanner,scanPlan} from './parameter-scan.js';
import {afgConfiguration} from './public/afg-status.js';
import {afgModel,afgTraps,allowedAmplitude,limitFields,readAfg,writeAfgPhase,validLimit} from './afg.js';
import http from 'node:http';
import {prepareRunPanel} from './acquisition-png.js';
import {MCS_PORT,prepareMcsAcquisition,readMcsState,readMcsSpectrum,startMcsAcquisition,stopMcsAcquisition} from './mcs.js';
import {createMcsMonitor} from './mcs-monitor.js';
import {TEMPERATURE_MONITOR_PORT,readTemperatureWithFallback} from './temperature-monitor.js';
import {prepareMcsFit,runMcsFit} from './mcs-fit.js';
import {kekVoltageFieldIds,readKekHv,readKekTemperatures,readKekCalibration,kekVoltageCommand,writeAndReadKekVoltage} from './kek-hv.js';
import {readFile,writeFile,rename,unlink} from 'node:fs/promises';
import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {browseDataDirectories,verifyDataDirectory} from './data-server-storage.js';
import {connectNas,nasAdminRequest} from './connect-nas.js';
import {calculate} from './public/calculator.js';
import {lookupIon,parseNubase,tagIonRoles} from './public/acquisition.js';
import {acquisitionNumberRules,timingReferenceNumberRules,validAcquisitionNumber} from './public/acquisition-numbers.js';
import {fpgaEjectionTimes,durationsFromTicks,roundTimingInput} from './public/durations.js';
import {chartFromReadback} from './public/readback.js';
import {previewBN2VetoRegisters} from './bn2-veto.js';
import {transferFields} from './public/transfer-section.js';
import {createTrapPresetStore} from './trap-presets.js';
import {defaultTrapDacConnections,validateTrapDacConnections,restoreSavedTrapDacConnections,trapVoltageFieldIds,trapVoltageCounts,validateTrapVoltages,validateTrapPreset} from './public/trap-voltages.js';
import {readTrapDacSnapshot,trapDacReadPlan,writeAndReadTrapDacChannel} from './trap-dac.js';
import {randomUUID} from 'node:crypto';
import {networkInterfaces} from 'node:os';
import {fileURLToPath} from 'node:url';
import {addresses,hex,config,compile,exchange} from './protocol.js';
const deviceFields=['ip','port','mrtofHvIP','mrtofHvPort','dacIP','dacPort','steererIP','steererPort','mcsIP','mcsPort'];
const extraDeviceFields=['temperatureMonitorIP','temperatureMonitorPort',
 'referenceAfgIP','flatAfgIP','analyteAfgIP'];
const plotPngNames=new Map([['spectrum','time-of-flight'],['rate','rate-meter']]);
const pngSignature=Buffer.from('89504e470d0a1a0a','hex');
const deviceVersions={
 fpgaVersion:['Wada'],mrtofHvVersion:['Schury V1','Iseg NHR'],
 dacVersion:['','100V','140V','200V','350V'],steererVersion:['','100V','140V','200V','350V'],
 mcsVersion:['MCS6'],temperatureMonitorVersion:[''],
};
const afgModels=['',afgModel];
const afgChannels=['1','2'];
const deviceChoices={...deviceVersions,
 referenceAfgChannel:afgChannels,flatAfgChannel:afgChannels,analyteAfgChannel:afgChannels,
 referenceAfgModel:afgModels,flatAfgModel:afgModels,analyteAfgModel:afgModels,
};
function normalizeHvSources(sources){
 if(!Array.isArray(sources)||!sources.length)throw Error('Keep at least one high-voltage source.');
 const ids=new Set(),names=new Set();
 return sources.map(source=>{
  if(!source||!['id','name','ip','port','version'].every(key=>typeof source[key]==='string'))
   throw Error('Incomplete high-voltage source.');
  const {id,version}=source;
  const name=source.name.trim(),ip=source.ip.trim(),port=source.port.trim();
  if(!/^[a-zA-Z0-9_-]{1,80}$/.test(id)||ids.has(id))throw Error('Invalid or repeated source ID.');
  if(!name||name.length>80||names.has(name.toLowerCase()))throw Error('Give each high-voltage source a unique name of 1–80 characters.');
  if(ip&&!isIPv4(ip))throw Error('Enter an IPv4 address or leave the IP blank for '+name+'.');
  if(port&&(!/^\d+$/.test(port)||+port<1||+port>65535))throw Error('Enter a port from 1 to 65535 or leave it blank for '+name+'.');
  if(!deviceChoices.mrtofHvVersion.includes(version))throw Error('Unsupported high-voltage source version.');
  ids.add(id);
  names.add(name.toLowerCase());
  return {id,name,ip,port,version};
 });
}

function normalizeDevicePreferences(values={}) {
 const preferences=Object.fromEntries([...deviceFields,...extraDeviceFields].map(field=>[
  field,typeof values[field]==='string'?values[field].trim():field==='port'?'4001':'']));
 for(const [field,enabled] of Object.entries(deviceChoices)){
  const saved=typeof values[field]==='string'?values[field].trim():undefined;
  preferences[field]=enabled.includes(saved)?saved:enabled[0];
 }
 for(const key of limitFields){
  const value=values[key];
  preferences[key]=validLimit(value)?value.trim():'';
 }
 if(values.hvSources!==undefined){
  preferences.hvSources=normalizeHvSources(values.hvSources);
  // The original source alone backs the existing single-crate driver.
  const primary=preferences.hvSources.find(source=>source.id==='mrtof');
  preferences.mrtofHvIP=primary?.ip??'';
  preferences.mrtofHvPort=primary?.port??'';
  preferences.mrtofHvVersion=primary?.version??deviceChoices.mrtofHvVersion[0];
 }
 return preferences;
}


function withSecondEjectionWidth(input){
 if(input&&Object.hasOwn(input,'MTejeW')&&!Object.hasOwn(input,'MTejeW2')){
  return {...input,MTejeW2:input.MTejeW};
 }
 return input;
}

function migrateParameters(input){
 input=withSecondEjectionWidth(input);
 if(!input||!Object.hasOwn(input,'FTdmp1'))return input;
 // Preserve both Cool-to-Through intervals and use the analyte cycle to anchor the shared lead.
 const {FTdmp1,FTdmp2,FTeje2dmp,...parameters}=input;
 return {
  ...parameters,
  FTcool1:input.FTcool1+FTdmp1,
  FTcool2:input.FTcool2+FTdmp2,
  FTejeLead:FTeje2dmp+FTdmp1,
 };
}

export function createApp({live=false,nhrReader=readNhr,scanDevices,scanOptions,afgReader=readAfg,afgPhaseWriter=writeAfgPhase,logTemperatures=false,logMcs=false,transport=exchange,trapDacReader=readTrapDacSnapshot,trapDacWriter=writeAndReadTrapDacChannel,mcsReader=(target,channel)=>readMcsSpectrum(target,channel,{includeBoth:true}),mcsStarter=startMcsAcquisition,mcsStopper=stopMcsAcquisition,nasAdminPort=0,nasConnector=connectNas,settingsFile=new URL('./settings.json',import.meta.url),trapPresetsFile=new URL('./trap-presets.json',import.meta.url),transferPresetsFile=new URL('./transfer-presets.json',import.meta.url),mrtofPresetsFile=new URL('./mrtof-presets.json',import.meta.url),host='127.0.0.1'}={}) {
 const trapPresets=createTrapPresetStore(trapPresetsFile);
 const mrtofPresets=createTrapPresetStore(mrtofPresetsFile,{
  validate:input=>validateTrapPreset(input,{fieldIds:kekVoltageFieldIds}),
  label:'MRTOF',
 });
 const transferIds=transferFields.map(([id])=>id);
 const transferPresets=createTrapPresetStore(transferPresetsFile,{
  validate:input=>validateTrapPreset(input,{fieldIds:transferIds}),
  label:'transfer',
 });
 const presetRoutes=new Map([['/api/transfer-presets',transferPresets],['/api/trap-presets',trapPresets],['/api/mrtof-presets',mrtofPresets]]);

 let trapDacReadInFlight=null,trapDacWriteInFlight=false;
 let mcsFitQueue=Promise.resolve();

 const urlHost=host.includes(':') ? `[${host}]` : host;
 const allowedHosts=new Set(['127.0.0.1','localhost',urlHost.toLowerCase()]);
 const seed=JSON.parse(readFileSync(new URL('./public/seed.json',import.meta.url)));
 let settings=existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile)) : {};
 if(settings.devicePreferences){
  // Older files stored zero-based indices. Convert only when loading from disk.
  const prefs=settings.devicePreferences;
  if(settings.afgChannelBase===undefined){
   for(const trap of afgTraps){
    const key=trap+'AfgChannel';
    if(prefs[key]==='0'||prefs[key]==='1')prefs[key]=String(Number(prefs[key])+1);
   }
  }
  settings.devicePreferences=normalizeDevicePreferences(prefs);
  settings.afgChannelBase=1;
 }
 for(const field of ['parameters','simulationParameters','lastSentParameters','lastSimulatedParameters']){
  if(Object.hasOwn(settings,field))settings[field]=migrateParameters(settings[field]);
 }
 function configuredMcsTarget(){
  const preferences=settings.devicePreferences;
  const ip=preferences?.mcsIP?.trim();
  if(!ip)return null;
  const port=preferences.mcsPort?.trim();
  if(port&&!/^\d+$/.test(port))throw Error('Enter a valid MCS port in Preferences.');
  return config({ip,port:port?Number(port):MCS_PORT});
 }
 const mcsMonitor=createMcsMonitor({live,reader:mcsReader,getTarget:configuredMcsTarget,readTemperature:(startMs,endMs)=>{
  const preferences=settings.devicePreferences;
  if(!preferences?.temperatureMonitorIP)return null;
  const port=preferences.temperatureMonitorPort;
  if(port&&!/^\d+$/.test(port))throw Error('Enter a valid Temperature Monitor port in Preferences.');
  const target=config({ip:preferences.temperatureMonitorIP,port:port?Number(port):TEMPERATURE_MONITOR_PORT});
  return readTemperatureWithFallback(target,startMs,endMs);
 }});
 function configuredTrapDacRead(){
  const preferences=settings.devicePreferences;
  const ip=preferences?.dacIP?.trim();
  if(!ip)return null;
  const port=preferences.dacPort?.trim();
  if(port&&!/^\d+$/.test(port))throw Error('Enter a valid 16-ch DAC port in Preferences.');
  const target=config({ip,port:port?Number(port):5001});
  const connections=Object.hasOwn(settings,'trapDacConnections')?restoreSavedTrapDacConnections(settings.trapDacConnections):defaultTrapDacConnections();
  return {target,connections};
 }
 const startupParameters=()=>(live ? settings.parameters : settings.simulationParameters??settings.parameters)??seed.parameters;
 // Store panel values in display units, independently of validated FPGA parameters.
 const timingDefaultsKey=live?'timingDefaults':'simulationTimingDefaults';
 const timingDefaults=()=>settings[timingDefaultsKey]??{};
 const lastSentParameters=()=>live ? settings.lastSentParameters : settings.lastSimulatedParameters??settings.simulationParameters;
 let parameters={...startupParameters()};
 const settingsPath=settingsFile instanceof URL ? fileURLToPath(settingsFile) : settingsFile;
 async function saveSettings(input,{sent=false}={}){
  const next={...settings};
  if(sent&&!live){
   next.simulationParameters=input;
   next.lastSimulatedParameters=input;
   next.lastSimulatedAt=Date.now();
  }else{
   next.parameters=input;
   if(sent){
    next.lastSentParameters=input;
    next.lastSentAt=Date.now();
   }else{
    delete next.simulationParameters;
    delete next[timingDefaultsKey];
   }
  }
  await persistSettings(next);
 }
 async function persistSettings(next){
  const temporary=settingsPath+'.'+randomUUID()+'.tmp';
  try{
   await writeFile(temporary,JSON.stringify(next,null,2));
   await rename(temporary,settingsPath);
   settings=next;
  }catch(error){
   await unlink(temporary).catch(()=>{});
   throw error;
  }
 }
 // The bundled BN mask selects BN1. Include the BN2 pair for user-defined previews.
 const previewOutputs=seed.outputs.map(output=>output.name==='BN'
  ? {...output,value:String(Number(output.value)|1<<24)}
  : output);
 const parameterNames=Object.keys(seed.parameters);
 function validateParameters(input,{bn2Veto=false}={}){
  const optional=bn2Veto ? [] : ['alignRF','swapLptRoles','vetoR','vetoT'];
  const valid=input&&Object.keys(input).every(name=>parameterNames.includes(name)||optional.includes(name))&&
   ['alignRF','swapLptRoles'].every(name=>!Object.hasOwn(input,name)||typeof input[name]==='boolean')&&parameterNames.every(name=>{
   const value=input[name];
   if(bn2Veto&&name==='extra'){
    return Array.isArray(value)&&value.length>=6&&value.every(Number.isFinite);
   }
   return Number.isFinite(value);
  });
  if(!valid)throw Error(bn2Veto
   ? `BN2-veto requires the ${parameterNames.length} timing fields, with at least six finite numbers in extra`
   : `All ${parameterNames.length} finite numeric parameters are required. alignRF and swapLptRoles must be booleans when supplied`);
 }
 function preview(input){
  validateParameters(input);
  const result=calculate(input,true);
  compile(result);
  const outputs=Object.hasOwn(input,'vetoR')
   ? previewOutputs.map(output=>output.name==='Veto' ? {...output,value:(1<<25)|(1<<26)} : output)
   : previewOutputs;
  return {...result,parameters:input,outputs};
 }
 preview(parameters);
 const token=randomUUID(),memory=new Map(addresses.map(a=>[a,0]));let busy=false,staged=null,nasConnecting=false;
 const hvReads=new Map(),temperatureHistory=new Map();
 let temperaturePoll,temperatureTimer,lastHvTarget,hvWrite;
 const hvTarget=(ip,port)=>config({ip,port:port===80 ? 5001 : port??5001});
 const configuredHvTarget=()=>{
  const preferences=settings.devicePreferences;
  if(preferences?.mrtofHvVersion==='Iseg NHR')return null;
  if(!preferences?.mrtofHvIP)return preferences ? null : lastHvTarget;
  return hvTarget(preferences.mrtofHvIP,preferences.mrtofHvPort ? Number(preferences.mrtofHvPort) : undefined);
 };
 async function pollTemperatures(){
  if(!live||!logTemperatures||temperaturePoll||hvWrite||hvReads.size)return;
  let target;
  try{target=configuredHvTarget();}catch{return;}
  if(!target)return;
  const key=JSON.stringify(target);
  const state=temperatureHistory.get(key)??{samples:[],error:null};
  temperatureHistory.set(key,state);
  const time=new Date().toISOString();
  temperaturePoll=readKekTemperatures(target)
   .then(temperatures=>{state.samples.push({time,temperatures});state.error=null;})
   .catch(error=>{state.error=error.message;})
   .finally(()=>{temperaturePoll=null;});
  await temperaturePoll;
 }
 const run=async(target,commands)=>live?transport(target,commands):commands.map(c=>{const a=parseInt(c.slice(1,3),16),old=memory.get(a)||0;if(c[0]==='W')memory.set(a,parseInt(c.slice(3,7),16));return old;});
 // A staged register read cannot identify the active outputs. Use only
 // verified timings for which this server sent the activation command.
 let lastActivation=null;
 function mcsEjectionTimes(){
  if(!lastActivation)return null;
  const {target,times}=lastActivation;
  const prefs=settings.devicePreferences;
  if(prefs?.ip&&(prefs.ip!==target.ip||Number(prefs.port||4001)!==target.port))return null;
  return times;
 }
 async function activateTiming(target,ticks){
  lastActivation=null;
  await run(target,['Z00\r\n']);
  lastActivation={target,times:fpgaEjectionTimes(ticks)};
 }
 const writeTimingWords=(target,words)=>run(target,words.map(w=>`W${hex(w.address,2)}${hex(w.value,4)}\r\n`));
 async function verifyTimingWords(target,words){
  const values=await run(target,words.map(w=>`R${hex(w.address,2)}\r\n`));
  const mismatch=words.find((word,index)=>word.value!==values[index]);
  if(mismatch)throw Error(`FPGA readback differs at register ${hex(mismatch.address,2)}.`);
 }
 let timingReferenceMasses;
 async function referenceMasses(){
  return timingReferenceMasses??=parseNubase(await readFile(new URL('./public/nubase_4.mas20.txt',import.meta.url),'utf8'));
 }
 async function validateAcquisitionIon(ion,charge=1){
  lookupIon(await referenceMasses(),ion,charge);
 }
 const acquisitionClients=new Set();
 const controlClients=new Set(),controlUpdates=new Map();
 function sendControlUpdate(response,update){
  response.write('event: control\ndata: '+JSON.stringify(update)+'\n\n');
 }
 function publishControl(key,value,origin){
  const previous=controlUpdates.get(key);
  if(previous&&JSON.stringify(previous.value)===JSON.stringify(value))return;
  const update={key,value,origin,id:randomUUID()};
  controlUpdates.delete(key);
  controlUpdates.set(key,update);
  for(const response of controlClients)sendControlUpdate(response,update);
 }
 let afgPending,phaseWriting=false;
 function afgReading(prefs,trap,channel,data){
    const limit=prefs[trap+'AfgMaxVpp'];
    let warning='';
    if(!limit)warning='No maximum configured';
    else if(data.amplitudeUnit!=='VPP'||data.amplitude===null)warning='Cannot compare with Vpp limit';
    else if(!allowedAmplitude(prefs,trap,data.amplitude))warning='Exceeds '+limit+' Vpp maximum';
    return {...data,channel,warning};
 }
 async function readAfgs(prefs,configuration){
  const readings={};
  for(const trap of afgTraps){
   const ip=prefs[trap+'AfgIP'],model=prefs[trap+'AfgModel'];
   if(!ip&&!model)continue;
   const channel=Number(prefs[trap+'AfgChannel']);
   try{
    const data=await afgReader({ip,model,channel});
    readings[trap]=afgReading(prefs,trap,channel,data);
   }catch(e){readings[trap]={channel,error:e.message};}
  }
  const snapshot={configuration,readings,readAt:Date.now()};
  if(configuration===afgConfiguration(settings.devicePreferences))publishControl('afg',snapshot);
  return snapshot;
 }
 function pollAfgs(){
  if(phaseWriting||scan.state().running)return;
  const prefs=settings.devicePreferences??{};
  const configuration=afgConfiguration(prefs);
  if(afgPending?.configuration===configuration)return afgPending.promise;
  const promise=readAfgs(prefs,configuration).finally(()=>{
   if(afgPending?.promise===promise)afgPending=undefined;
  });
  afgPending={configuration,promise};
  return promise;
 }
 let acquisitionFolder, acquisitionTimer;
 function currentAcquisitionFolder(){
  const now=new Date();
  const date=[now.getFullYear()%100,now.getMonth()+1,now.getDate()]
   .map(part=>String(part).padStart(2,'0')).join('');
  return `h:\\data\\${date}\\runs\\`;
 }
 function publishAcquisitionFolder(client){
  const folder=currentAcquisitionFolder();
  const message=`data: ${JSON.stringify(folder)}\n\n`;
  if(folder!==acquisitionFolder){
   acquisitionFolder=folder;
   for(const response of acquisitionClients)response.write(message);
  }
  if(client)client.write(message);
 }
 const scan=createScanner(state=>publishControl('scan',state),scanOptions);
 let pendingChanges=0;
 const scanReadOnly=new Set(['/api/mcs/fit','/api/mcs/header-preview','/api/mcs/state','/api/mcs/plot-png','/api/timing-preview']);
 const server=http.createServer(async(req,res)=>{
  let changing=false;
  const reply=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
  try {
   const requestHost=(req.headers.host||'').toLowerCase().replace(/:\d+$/,'');
   if(!allowedHosts.has(requestHost))return reply(403,{error:'Host header does not match the configured server'});
   if(req.method==='GET') {
    if(req.url==='/api/acquisition/events'||req.url==='/api/acquisition/output-folder'||req.url==='/api/acquisition/events?controls=1'){
     res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
     publishAcquisitionFolder(res);
     if(req.url!=='/api/acquisition/output-folder')res.write('event: diagnostics\ndata: []\n\n');
     if(req.url==='/api/acquisition/events?controls=1'){
      for(const update of controlUpdates.values())sendControlUpdate(res,update);
      controlClients.add(res);
     }
     acquisitionClients.add(res);
     acquisitionTimer??=setInterval(publishAcquisitionFolder,1000).unref();
     res.on('close',()=>{
      acquisitionClients.delete(res);
      controlClients.delete(res);
      if(!acquisitionClients.size){
       clearInterval(acquisitionTimer);
       acquisitionTimer=undefined;
      }
     });
     return;
    }
    if(req.url==='/api/parameters')return reply(200,{...preview(parameters),timingDefaults:timingDefaults()});
    if(req.url==='/api/parameters?restore=1'){
     const sent=lastSentParameters();
     const local=startupParameters();
     return reply(200,{
      ...preview(sent??local),
      restoredSent:!!sent,
      lastSentAt:live ? settings.lastSentAt : settings.lastSimulatedAt,
      localRfWait:local.rf2acc,
      timingDefaults:timingDefaults(),
     });
    }
    if(req.url==='/api/session')return reply(200,{
     token,serverTimeMs:Date.now(),scan:scan.state(),nodePlatform:process.platform,nodeTimeZone:Intl.DateTimeFormat().resolvedOptions().timeZone,
     mode:live?'LIVE HARDWARE':'SIMULATION',devicePreferences:settings.devicePreferences??null,
     mcsEjectionTimes:mcsEjectionTimes(),
     timingReference:settings.timingReference??null,
     scaledTimingWarning:settings.scaledTimingWarning===true,
     acquisitionDefaults:{...settings.acquisitionDefaults,
      ...(settings.acquisitionRunFolder===currentAcquisitionFolder()?{}:{run:undefined})},
     dataServerMountPoint:settings.dataServerMountPoint??'',
     nasConnectAvailable:nasAdminRequest(req,nasAdminPort),
    });
    if(req.url==='/api/mcs/roi-rates'){
     if(req.headers['x-mrtof-token']!==token)return reply(403,{error:'Invalid session token'});
     return reply(200,mcsMonitor.rateSnapshot(req.headers['x-mrtof-rate-version']));
    }
    if(req.url==='/api/mcs/spectrum'||req.url.startsWith('/api/mcs/spectrum?')){
     if(req.headers['x-mrtof-token']!==token)return reply(403,{error:'Invalid session token'});
     return reply(200,mcsMonitor.snapshot());
    }
    if(req.url==='/api/trap-dac-connections'){
     if(req.headers['x-mrtof-token']!==token)return reply(403,{error:'Invalid session token'});
     const connections=Object.hasOwn(settings,'trapDacConnections')?restoreSavedTrapDacConnections(settings.trapDacConnections,{allowLegacy:true}):defaultTrapDacConnections();
     return reply(200,{connections});
    }
    if(presetRoutes.has(req.url)){
     if(req.headers['x-mrtof-token']!==token)return reply(403,{error:'Invalid session token'});
     return reply(200,{presets:await presetRoutes.get(req.url).list()});
    }
    if(req.url==='/api/hv/temperatures'||req.url.startsWith('/api/hv/temperatures?')){
     if(req.headers['x-mrtof-token']!==token)return reply(403,{error:'Invalid session token'});
     const target=live ? configuredHvTarget() : null;
     const key=target ? JSON.stringify(target) : null;
     const state=temperatureHistory.get(key);
     const query=new URL(req.url,'http://localhost').searchParams;
     const offset=Number(query.get('offset'));
     const samples=state?.samples??[];
     const start=query.get('target')===key&&Number.isSafeInteger(offset)&&offset>=0&&offset<=samples.length ? offset : 0;
     return reply(200,{target:key,start,next:samples.length,samples:samples.slice(start),error:state?.error,simulation:!live});
    }
    const files={'/steerer.png':'steerer.png','/transfer-section.js':'transfer-section.js','/transfer-section.css':'transfer-section.css','/plotly-layout-scale.js':'plotly-layout-scale.js','/desktop-layout.css':'desktop-layout.css','/desktop-layout.js':'desktop-layout.js','/layout-coordinates.js':'layout-coordinates.js','/scan-viewer.html':'scan-viewer.html','/scan-viewer.js':'scan-viewer.js','/roi-rates.html':'roi-rates.html','/roi-rates.js':'roi-rates.js','/':'index.html','/afg-status.js':'afg-status.js','/rate-meter.html':'rate-meter.html','/spectrum.html':'spectrum.html','/trap-voltages.js':'trap-voltages.js','/mrtof-voltages.js':'mrtof-voltages.js','/mrtof-voltages.css':'mrtof-voltages.css','/trap-assembly.png':'trap-assembly.png','/mrtof-electrodes.png':'mrtof-electrodes.png','/mrtof-hv-panel.png':'mrtof-hv-panel.png','/durations.js':'durations.js','/readback.js':'readback.js','/timing-plot.js':'timing-plot.js','/timing-table.js':'timing-table.js','/vendor/plotly/plotly-basic.min.js':'vendor/plotly/plotly-basic.min.js','/calculator.js':'calculator.js','/app.js':'app.js','/style.css':'style.css','/seed.json':'seed.json','/acquisition-png.js':'acquisition-png.js','/acquisition-panel.js':'acquisition-panel.js','/mcs-spectrum.js':'mcs-spectrum.js','/mcs-fit-ui.js':'mcs-fit-ui.js','/device-preferences.js':'device-preferences.js','/acquisition.js':'acquisition.js','/acquisition-numbers.js':'acquisition-numbers.js','/nubase_4.mas20.txt':'nubase_4.mas20.txt'};
    if(!files[req.url])return reply(404,{error:'Not found'});
    const data=await readFile(new URL('./public/'+files[req.url],import.meta.url));res.writeHead(200,{'Content-Type':req.url.endsWith('.js')?'text/javascript':req.url.endsWith('.css')?'text/css':req.url.endsWith('.json')?'application/json':req.url.endsWith('.png')?'image/png':req.url.endsWith('.txt')?'text/plain; charset=utf-8':'text/html','Content-Security-Policy':"default-src 'self'; img-src 'self' data: blob:; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'",'Cache-Control':'no-store'});return res.end(data);
   }
   const presetPath=req.url?.replace(/\/(load|delete)$/, '');
   const presetStore=presetRoutes.get(presetPath);
   if(req.method!=='POST'||(!presetStore&&!['/api/scan/start','/api/scan/stop','/api/acquisition/default','/api/mcs/spectrum','/api/mcs/fit','/api/mcs/header-preview','/api/mcs/state','/api/mcs/start','/api/mcs/stop','/api/mcs/plot-png','/api/data-server-mount','/api/connect-nas','/api/afg/read','/api/afg/phase','/api/trap-dac/read','/api/trap-dac/write','/api/trap-dac/write-all','/api/trap-dac-connections','/api/device-preferences','/api/timing-reference','/api/hv/nhr-read','/api/hv/calibration','/api/hv/write','/api/hv/read','/api/stage','/api/read','/api/activate','/api/calculate','/api/timing-preview','/api/save','/api/timing-default','/api/rf-wait'].includes(req.url)))return reply(404,{error:'Not found'});
   if(req.headers['x-mrtof-token']!==token||!req.headers['content-type']?.startsWith('application/json'))return reply(403,{error:'Invalid session token or content type. Refresh this page if the server was restarted.'});
   const requestLimit=['/api/mcs/plot-png','/api/mcs/start'].includes(req.url)?12*1024*1024:20000;
   let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>requestLimit)throw Error('Request too large');}const b=JSON.parse(raw);
   if(req.url==='/api/scan/start'||req.url==='/api/scan/stop'){
    if(req.url==='/api/scan/stop'){
     if(!scan.state().running||b?.id!==scan.state().id)return reply(409,{error:'This scan is no longer running.'});
     return reply(200,await scan.stop());
    }
    if(scan.state().running||pendingChanges||busy||afgPending)return reply(409,{error:'A scan or control change is already in progress.'});
    const {roi,channel}=mcsMonitor.snapshot();
    if(!roi)return reply(409,{
     code:'SCAN_ROI_REQUIRED',
     error:'Ctrl-drag on the fixed Time-of-flight spectrum to set an ROI, then press Start Scan again.',
    });
    const prefs=settings.devicePreferences??{};
    const plan={...scanPlan(b,prefs),roi,channel,mode:live?'LIVE':'SIMULATION'};
    if(live&&b.live!==true)return reply(409,{error:'Explicit live scan request required.'});
    const devices=scanDevices?scanDevices(b,plan):live?liveScanDevices(b,plan,{
     prefs,target:configuredMcsTarget(),trapSource:configuredTrapDacRead,dacWriter:trapDacWriter,
     readRf:async()=> (await readAfgs(prefs,afgConfiguration(prefs))).readings,
    }):simulatedScanDevices(b,plan);
    return reply(200,scan.start(b,settings,plan,devices));
   }
   if(!scanReadOnly.has(req.url)){
    if(scan.state().running)return reply(409,{error:'Stop the parameter scan before changing settings or acquisition.'});
    changing=true;
    pendingChanges++;
   }
   const origin=req.headers['x-mrtof-client'];
   const publish=(key,value)=>publishControl(key,value,origin);
   const publishTiming=()=>publish('timing',{...preview(parameters),timingDefaults:timingDefaults()});
   if(req.url==='/api/acquisition/default'){
    const {name}=b??{};
    let {value}=b??{};
    if(typeof name!=='string')return reply(400,{error:'Invalid acquisition setting.'});
    const ionField=['unknownNuclide','referenceNuclide','ion'].includes(name);
    const group=Object.hasOwn(acquisitionNumberRules,name)||name==='unknownNuclide'||name==='referenceNuclide'||name==='tag0Role'
     ?'acquisitionDefaults':Object.hasOwn(timingReferenceNumberRules,name)||name==='ion'?'timingReference':null;
    if(!group)return reply(400,{error:'Invalid acquisition setting.'});
    if(ionField){
     if(typeof value!=='string'||!value.trim())return reply(400,{error:'Enter a nuclide or isotope composition.'});
     value=value.trim();
     await validateAcquisitionIon(value);
    }else if(name==='tag0Role'){
     if(value!=='analyte'&&value!=='reference')return reply(400,{error:'Select Analyte or Reference for TAG0.'});
    }else if(!validAcquisitionNumber(value,(group==='acquisitionDefaults'?acquisitionNumberRules:timingReferenceNumberRules)[name])){
     return reply(400,{error:'Invalid acquisition numeric value.'});
    }
    if(busy)return reply(409,{error:'Another device or settings transaction is running. Press Enter to retry.'});
    busy=true;
    try{
     const next={...settings,[group]:{...settings[group],[name]:value},
      ...(name==='run'?{acquisitionRunFolder:currentAcquisitionFolder()}:{})};
     if(name==='referenceTime'&&value!==settings.timingReference?.referenceTime)delete next.scaledTimingWarning;
     await persistSettings(next);
     publish('acquisition:'+name,{value,scaledTimingWarning:settings.scaledTimingWarning===true,
      ...(name==='run'?{folder:currentAcquisitionFolder()}:{})});
     return reply(200,{name,value,...(name==='referenceTime'?{scaledTimingWarning:settings.scaledTimingWarning===true}:{})});
    }finally{busy=false;}
   }
   if(req.url==='/api/connect-nas'){
    if(!nasAdminRequest(req,nasAdminPort))return reply(403,{error:'Open the Pi NAS setup port through an SSH tunnel.'});
    if(nasConnecting)return reply(409,{error:'A NAS connection is already in progress.'});
    nasConnecting=true;
    try{return reply(200,await nasConnector(b));}
    finally{nasConnecting=false;}
   }
   if(req.url==='/api/data-server-mount'){
    const mountPoint=typeof b?.mountPoint==='string'?b.mountPoint.trim():'';
    if(b?.browse===true)return reply(200,await browseDataDirectories(mountPoint));
    const savedMount=mountPoint===settings.dataServerMountPoint?settings.dataServerFilesystem:null;
    const expected=savedMount??b?.expectedMount;
    const verified=mountPoint||b?.checkOnly===true?await verifyDataDirectory(mountPoint,expected):null;
    if(b?.checkOnly===true)return reply(200,{mountPoint,mount:verified.mount});
    if(busy)return reply(409,{error:'Another device or settings transaction is running.'});
    busy=true;
    try{
     await persistSettings({...settings,dataServerMountPoint:mountPoint,dataServerFilesystem:verified?.mount??null});
     publish('mount',mountPoint);
     return reply(200,{mountPoint});
    }finally{busy=false;}
   }
   if(req.url==='/api/mcs/plot-png'){
    if(!settings.dataServerMountPoint)throw Error('Set the Data server mount point in Preferences first.');
    const name=plotPngNames.get(b?.plot);
    if(!name||typeof b?.png!=='string'||!b.png.startsWith('data:image/png;base64,'))
     throw Error('Provide a PNG image from a supported plot.');
    const image=Buffer.from(b.png.slice('data:image/png;base64,'.length),'base64');
    if(image.length<33||!image.subarray(0,8).equals(pngSignature))throw Error('Invalid PNG image.');
    const {directory}=await verifyDataDirectory(settings.dataServerMountPoint,settings.dataServerFilesystem);
    const stamp=new Date().toISOString().replaceAll(':','-');
    const path=join(directory,`${name}-${stamp}-${randomUUID().slice(0,8)}.png`);
    await writeFile(path,image,{flag:'wx'});
    return reply(201,{path});
   }
   if(req.url==='/api/mcs/spectrum'){
    let calibration;
    if(b?.rateRoi?.action==='add'&&b.rateRoi.role!==undefined){
     const roles=tagIonRoles(settings.acquisitionDefaults?.tag0Role);
     if(![0,1].includes(b.rateRoi.tag)||roles[b.rateRoi.tag]!==b.rateRoi.role)
      throw Error('The acquisition TAG assignment changed. Try Make ROI again.');
    }
    if(b?.rateRoi?.action==='recenter'){
     calibration={masses:await referenceMasses(),mcsEjectionTimes:mcsEjectionTimes(),timingReference:settings.timingReference,acquisitionDefaults:settings.acquisitionDefaults};
    }
    const state=mcsMonitor.select(b,calibration);
    publish('mcs',state.version);
    return reply(200,state);
   }
   if(req.url==='/api/mcs/header-preview'){
    const setup=prepareMcsAcquisition(b?.setup,b?.timing?.parameters);
    return reply(200,{commentCommands:setup.commentCommands});
   }
   if(req.url==='/api/mcs/state'){
    if(!live)return reply(409,{error:'MCS state is unavailable in simulation mode.'});
    const target=configuredMcsTarget();
    if(!target)return reply(400,{error:'Set the MCS IP in Preferences first.'});
    if(busy)return reply(409,{error:'Another device or settings transaction is running.'});
    busy=true;
    try{return reply(200,await readMcsState(target));}
    finally{busy=false;}
   }
   if(req.url==='/api/mcs/start'||req.url==='/api/mcs/stop'){
    if(!live)return reply(409,{error:'Live MCS acquisition is unavailable in simulation mode.'});
    const starting=req.url==='/api/mcs/start';
    if(starting&&b?.exec!==true)return reply(400,{error:'Select Run before starting the MCS.'});
    const target=configuredMcsTarget();
    if(!target)return reply(400,{error:'Set the MCS IP in Preferences first.'});
    const setup=starting?prepareMcsAcquisition(b.setup,b.timing?.parameters):null;
    const runNumber=starting?b.setup?.run:undefined;
    if(runNumber!==undefined&&(!validAcquisitionNumber(runNumber,acquisitionNumberRules.run)||!Number.isSafeInteger(runNumber+1))){
     return reply(400,{error:'Enter a nonnegative Run# that can be incremented.'});
    }
    let beforeStart;
    if(starting&&b.timing!==undefined){
     const fpga=config(b.timing);
     const timing=preview(b.timing.parameters);
     const words=compile(timing);
     beforeStart=async()=>{
      staged=null;
      controlUpdates.delete('fpga-readback');
      publish('fpga-stage',{target:fpga,revision:randomUUID()});
      try{
       await writeTimingWords(fpga,words);
       await verifyTimingWords(fpga,words);
       await activateTiming(fpga,timing.ticks);
       // Include the initiating tab. These verified registers contain timing
       // edges only, not the routing masks and polarity from a manual Read.
       parameters={...timing.parameters};
       publishControl('timing',{...timing,acquisitionRead:{...fpga,timestamp:Date.now()}});
      }catch(error){
       throw Error('Could not apply acquisition FPGA timing: '+error.message);
      }
     };
    }
    if(busy)return reply(409,{error:'Another device or settings transaction is running.'});
    busy=true;
    try{
     let result;
     if(starting){
      const acquisitionRunFolder=currentAcquisitionFolder();
      try{
       const afterStop=async()=>{
        publishControl('panel-png:status',{message:'Preparing the run folder and saving the panel PNG…'});
        const outcome=await prepareRunPanel(settings,setup.listPath,b.panelPng);
        publishControl('panel-png:status',outcome);
       };
       const started=await mcsStarter(target,setup,{afterStop,beforeStart});
       mcsMonitor.refreshAfterAcquisitionChange(true);
       result={listPath:setup.listPath};
       if(started?.readbackWarning)result.readbackWarning=started.readbackWarning;
      }catch(error){
       result={error:error.message};
      }
      if(runNumber!==undefined&&acquisitionRunFolder===currentAcquisitionFolder()){
       result.nextRun=runNumber+1;
       try{
        await persistSettings({...settings,acquisitionRunFolder,
         acquisitionDefaults:{...settings.acquisitionDefaults,run:result.nextRun}});
        publish('acquisition:run',{value:result.nextRun,folder:acquisitionRunFolder});
       }catch(error){
        result.runSaveError='Could not save the next Run# on the server. '+error.message;
       }
      }
      if('error' in result)return reply(502,result);
     }else {
      result=await mcsStopper(target,b?.fallback);
      mcsMonitor.refreshAfterAcquisitionChange();
     }
     publish('mcs',randomUUID());
     return reply(200,result);
    }catch(error){
     return reply(502,{error:error.message});
    }finally{busy=false;}
   }
   if(req.url==='/api/mcs/fit'){
    const fitRequest=prepareMcsFit(mcsMonitor.snapshot(),b);
    const fit=mcsFitQueue.then(()=>runMcsFit(fitRequest));
    mcsFitQueue=fit.catch(()=>{});
    return reply(200,await fit);
   }
   if(req.url==='/api/trap-dac/write'){
    if(!trapVoltageFieldIds.includes(b?.fieldId))throw Error('Unknown trap voltage field.');
    const setpoint=trapVoltageCounts(b?.voltage)/100;
    if(!live)return reply(200,{mode:'simulation'});
    if(busy||trapDacReadInFlight||trapDacWriteInFlight)return reply(409,{error:'Another control or trap DAC transaction is in progress. Press Enter again when it finishes.'});
    const source=configuredTrapDacRead();
    if(!source)return reply(400,{error:'Set the 16-ch DAC IP in Preferences first.'});
    const {target,connections}=source;
    const address=trapDacReadPlan(connections).find(item=>item.fieldId===b.fieldId);
    if(!address)return reply(400,{error:'No DAC channel is assigned to this voltage field.'});
    trapDacWriteInFlight=true;
    try{
     const result=await trapDacWriter(target,address.dac,address.channel,setpoint);
     if(!Number.isFinite(result?.readback)||result.setpoint!==setpoint)throw Error('Invalid write/readback result.');
     publish('trap:'+b.fieldId,setpoint);
     return reply(200,{mode:'live',fieldId:b.fieldId,dac:address.dac,channel:address.channel,setpoint,readback:result.readback});
    }catch(error){
     return reply(502,{error:'Trap DAC write failed ('+target.ip+':'+target.port+'): '+error.message});
    }finally{trapDacWriteInFlight=false;}
   }
   if(req.url==='/api/trap-dac/write-all'){
    const voltages=validateTrapVoltages(b?.voltages);
    for(const id of trapVoltageFieldIds){
     if(voltages[id]!==null)voltages[id]=trapVoltageCounts(voltages[id])/100;
    }
    if(!live)return reply(200,{mode:'simulation'});
    if(busy||trapDacReadInFlight||trapDacWriteInFlight)return reply(409,{error:'Another control or trap DAC transaction is in progress. Try again when it finishes.'});
    const source=configuredTrapDacRead();
    if(!source)return reply(400,{error:'Set the 16-ch DAC IP in Preferences first.'});
    const {target,connections}=source;
    const plan=trapDacReadPlan(connections);
    const mapped=new Set(plan.map(({fieldId})=>fieldId));
    // Validate every field and address before the first physical write.
    for(const id of trapVoltageFieldIds){
     if(mapped.has(id)&&voltages[id]===null)throw Error('Enter a voltage for '+id+' before Set All.');
     if(!mapped.has(id)&&voltages[id]!==null)throw Error('No DAC channel is assigned to '+id+'. Define DAC Connections first.');
    }
    if(!plan.length)throw Error('No DAC channels are assigned.');
    trapDacWriteInFlight=true;
    const results=[];
    const streaming=b.progress===true;
    const sendProgress=event=>{
     if(streaming&&!res.destroyed)res.write(JSON.stringify(event)+'\n');
    };
    try{
     if(streaming){
      res.writeHead(200,{'Content-Type':'application/x-ndjson','Cache-Control':'no-store'});
      res.flushHeaders();
      sendProgress({completed:0,total:plan.length});
     }
     // The legacy DAC server handles one request per connection. Serialize
     // writes and readbacks; the batch is not an atomic hardware operation.
     for(const {fieldId,dac,channel} of plan){
      const setpoint=voltages[fieldId];
      const result=await trapDacWriter(target,dac,channel,setpoint);
      if(!Number.isFinite(result?.readback)||result.setpoint!==setpoint)throw Error('Invalid write/readback result.');
      const entry={fieldId,dac,channel,setpoint,readback:result.readback};
      results.push(entry);
      publish('trap:'+fieldId,setpoint);
      sendProgress({completed:results.length,total:plan.length,entry});
     }
     if(streaming){
      sendProgress({done:true,mode:'live',results});
      return res.end();
     }
     return reply(200,{mode:'live',results});
    }catch(error){
     const failure={error:'Set All stopped after '+results.length+' of '+plan.length+' writes with readback ('+(plan[results.length]?.fieldId??'response')+'): '+error.message+'. Device state may be partially updated. Use Read before retrying.'};
     if(streaming){
      sendProgress(failure);
      return res.end();
     }
     return reply(502,failure);
    }finally{trapDacWriteInFlight=false;}
   }
   if(req.url==='/api/afg/phase'){
    const prefs=settings.devicePreferences??{};
    const {phaseDeg,configuration}=b??{};
    if(!Number.isFinite(phaseDeg)||Math.abs(phaseDeg)>360)return reply(400,{error:'Enter a phase between −360° and 360°.'});
    if(!live)return reply(200,{mode:'simulation'});
    if(configuration!==afgConfiguration(prefs))return reply(409,{error:'AFG settings changed. Refresh before retrying.'});
    if(busy||afgPending)return reply(409,{error:'Another operation is in progress. Press Enter again when it finishes.'});
    const target={ip:prefs.flatAfgIP,model:prefs.flatAfgModel,channel:Number(prefs.flatAfgChannel)};
    if(!target.ip||!target.model)return reply(400,{error:'Configure the flat trap AFG in Preferences.'});
    phaseWriting=busy=true;
    try{
     const data=await afgPhaseWriter(target,phaseDeg);
     const previous=controlUpdates.get('afg')?.value;
     const flat=afgReading(prefs,'flat',target.channel,data);
     const snapshot={configuration,readings:{...previous?.readings,flat},readAt:Date.now()};
     publishControl('afg',snapshot);
     return reply(200,snapshot);
    }catch(error){
     return reply(502,{error:error.message});
    }finally{phaseWriting=busy=false;}
   }
   if(req.url==='/api/afg/read'){
    if(phaseWriting)return reply(409,{error:'Phase write in progress.'});
    if(!live)return reply(200,{mode:'simulation'});
    if(b?.explicitRead!==true)return reply(400,{error:'Use Read AFGs to request readings.'});
    return reply(200,await pollAfgs());
   }
   if(req.url==='/api/trap-dac/read'){
    if(!live)return reply(200,{mode:'simulation'});
    if(trapDacWriteInFlight)return reply(409,{error:'A trap DAC write is in progress. Read again when it finishes.'});
    const source=configuredTrapDacRead();
    if(!source)return reply(200,{mode:'unconfigured'});
    const {target,connections}=source;
    const plan=trapDacReadPlan(connections);
    if(!plan.length)return reply(200,{mode:'unassigned'});
    const key=JSON.stringify(source);
    if(trapDacReadInFlight&&trapDacReadInFlight.key!==key)return reply(409,{error:'A trap DAC read is already in progress. Try again when it finishes.'});
    if(!trapDacReadInFlight){
     const snapshot={key,completed:0,total:plan.length,listeners:new Set()};
     const pending=Promise.resolve().then(()=>trapDacReader(target,connections,{
      onProgress:({completed})=>{
       snapshot.completed=completed;
       for(const listener of snapshot.listeners)listener({completed,total:snapshot.total});
      },
     }));
     snapshot.pending=pending;
     trapDacReadInFlight=snapshot;
     pending.finally(()=>{if(trapDacReadInFlight?.pending===pending)trapDacReadInFlight=null;}).catch(()=>{});
    }
    const snapshot=trapDacReadInFlight;
    const streaming=b.progress===true;
    const send=event=>{
     if(!res.destroyed)res.write(JSON.stringify(event)+'\n');
    };
    const finish=(status,data)=>{
     if(!streaming)return reply(status,data);
     send(status===200?{done:true,...data}:data);
     return res.end();
    };
    if(streaming){
     res.writeHead(200,{'Content-Type':'application/x-ndjson','Cache-Control':'no-store'});
     res.flushHeaders();
     snapshot.listeners.add(send);
     res.once('close',()=>snapshot.listeners.delete(send));
     send({completed:snapshot.completed,total:snapshot.total});
    }
    try{
     const readings=await snapshot.pending;
     if(JSON.stringify(configuredTrapDacRead())!==key)return finish(409,{error:'DAC preferences or connections changed during the read. Read again.'});
     if(!readings||Object.keys(readings).length!==plan.length||plan.some(({fieldId})=>!Number.isFinite(readings[fieldId]))){
      throw Error('Incomplete trap DAC readback.');
     }
     for(const [id,value] of Object.entries(readings))publish('trap:'+id,value);
     return finish(200,{mode:'live',readings,target,unassigned:trapVoltageFieldIds.length-plan.length});
    }catch(error){
     return finish(502,{error:'Trap DAC read failed ('+target.ip+':'+target.port+'): '+error.message});
    }finally{snapshot.listeners.delete(send);}
   }
   if(req.url==='/api/trap-dac-connections'){
    if(trapDacWriteInFlight)return reply(409,{error:'Wait for the trap DAC write before changing connections.'});
    const connections=validateTrapDacConnections(b?.connections);
    if(busy)return reply(409,{error:'Another device or settings transaction is running. Try saving again.'});
    busy=true;
    try{
     await persistSettings({...settings,trapDacConnections:connections});
     for(const key of controlUpdates.keys())if(key.startsWith('trap:'))controlUpdates.delete(key);
     publish('trap-connections',connections);
     return reply(200,{connections});
    }finally{busy=false;}
   }
   if(presetStore){
    if(req.url===presetPath){
     const preset=await presetStore.save(b);
     publish(presetPath,randomUUID());
     return reply(201,{preset});
    }
    if(req.url.endsWith('/load'))return reply(200,{preset:await presetStore.load(b?.id)});
    const presets=await presetStore.delete(b?.id,b?.confirm);
    publish(presetPath,randomUUID());
    return reply(200,{presets});
   }
   if(req.url==='/api/timing-reference'){
    const {ion,charge,injectionCloseTime,bValue,pdtTime,referenceLaps,referenceTime,noLapTime}=b?.timingReference??{};
    if(typeof ion!=='string')throw Error('Enter a reference ion.');
    if(![1,2,3].includes(charge))throw Error('Charge state must be 1, 2, or 3.');
    if(![injectionCloseTime,bValue,pdtTime].every(Number.isFinite))
     throw Error('Enter numeric values for Injection Time, b-value, and PDT time.');
    if(referenceLaps!==undefined&&(!Number.isSafeInteger(referenceLaps)||referenceLaps<0))
     throw Error('Calibration laps must be a nonnegative integer.');
    if(referenceTime!==undefined&&!Number.isFinite(referenceTime))
     throw Error('Enter a numeric Calibration TOF.');
    if(noLapTime!==undefined&&!Number.isFinite(noLapTime))
     throw Error('Enter a numeric no-lap time.');
    await validateAcquisitionIon(ion,charge);
    if(busy)return reply(409,{error:'Another device or settings transaction is running. Try saving again.'});
    busy=true;
    try{
     const timingReference={ion:ion.trim(),charge,injectionCloseTime,bValue,pdtTime,
      noLapTime:noLapTime??settings.timingReference?.noLapTime,
      referenceLaps:referenceLaps??settings.timingReference?.referenceLaps,
      referenceTime:referenceTime??settings.timingReference?.referenceTime};
     await persistSettings({...settings,timingReference,
      ...(b.scaledFromReference===true?{scaledTimingWarning:true}:{})});
     for(const [name,value] of Object.entries(timingReference)){
      if(value!==undefined)publish('acquisition:'+name,{value,scaledTimingWarning:settings.scaledTimingWarning===true});
     }
     return reply(200,{timingReference,scaledTimingWarning:settings.scaledTimingWarning===true});
    }finally{busy=false;}
   }
   if(req.url==='/api/device-preferences'){
    if(trapDacWriteInFlight||hvWrite)return reply(409,{error:'Wait for the voltage write before changing device preferences.'});
    if(b?.importBrowserSettings===true&&settings.devicePreferences){
     return reply(200,{devicePreferences:settings.devicePreferences});
    }
    const versionOnly=Object.hasOwn(b??{},'versionChange');
    let submitted;
    if(versionOnly){
     const {field,value,confirmed}=b.versionChange??{};
     if(confirmed!==true||!Object.hasOwn(deviceVersions,field)||field==='temperatureMonitorVersion'||field==='mrtofHvVersion'||
      typeof value!=='string'||!value.trim()||!deviceVersions[field].includes(value.trim()))
      return reply(400,{error:'A supported device version and explicit confirmation are required.'});
     submitted={[field]:value};
    }else{
     if(!b?.devicePreferences||!deviceFields.every(field=>typeof b.devicePreferences[field]==='string'))
      return reply(400,{error:'Enter IP and port settings for each device. Unused fields may be blank.'});
     submitted=b.devicePreferences;
     for(const field of limitFields)
      if(Object.hasOwn(submitted,field)&&!validLimit(submitted[field]))
       return reply(400,{error:'Max Set Value must be positive in Vpp or blank to disable amplitude entry.'});
     for(const field of extraDeviceFields)
      if(Object.hasOwn(submitted,field)&&typeof submitted[field]!=='string')
       return reply(400,{error:'Enter device addresses and ports as text.'});
     for(const [field,enabled] of Object.entries(deviceChoices))
      if(Object.hasOwn(submitted,field)&&(typeof submitted[field]!=='string'||!enabled.includes(submitted[field].trim())))
       return reply(400,{error:'Unsupported or disabled device version, model or channel: '+field});
    }
    // Partial version saves never overwrite unsaved address/port edits.
    const devicePreferences=normalizeDevicePreferences({...settings.devicePreferences,...submitted});
    if(busy)return reply(409,{error:'Another device or settings transaction is running. Try saving again.'});
    busy=true;
    try{
     const old=settings.devicePreferences;
     await persistSettings({...settings,devicePreferences,afgChannelBase:1});
     for(const key of controlUpdates.keys()){
      if((key.startsWith('trap:')&&(old?.dacIP!==devicePreferences.dacIP||old?.dacPort!==devicePreferences.dacPort))||
       (key.startsWith('hv:')&&(old?.mrtofHvIP!==devicePreferences.mrtofHvIP||old?.mrtofHvPort!==devicePreferences.mrtofHvPort||old?.mrtofHvVersion!==devicePreferences.mrtofHvVersion)))controlUpdates.delete(key);
     }
     publish('preferences',devicePreferences);
     if(live&&server.listening&&afgConfiguration(old)!==afgConfiguration(devicePreferences)){
      controlUpdates.delete('afg');
      void pollAfgs();
     }
     if(!versionOnly)void pollTemperatures();
     return reply(200,{devicePreferences});
    }finally{busy=false;}
   }
   if(req.url==='/api/hv/nhr-read'){
    const source=settings.devicePreferences?.hvSources?.find(s=>s.id===b?.source?.id);
    if(!source?.ip||source.version!=='Iseg NHR'||Object.keys(source).some(k=>source[k]!==b.source[k]))
     return reply(400,{error:'Save the NHR source with its IP address before reading.'});
    if(!live)return reply(409,{error:'Simulation mode. No NHR hardware read.'});
    if(busy||hvWrite)return reply(409,{error:'A device operation is in progress.'});
    busy=true;
    try{return reply(200,await nhrReader(config({ip:source.ip,port:Number(source.port)||5002})));}
    catch(error){return reply(502,{error:'NHR read failed: '+error.message});}
    finally{busy=false;}
   }
   if(req.url.startsWith('/api/hv/')&&settings.devicePreferences?.mrtofHvVersion==='Iseg NHR')
    return reply(409,{error:'Iseg NHR has no electrode mapping yet. Use Read NHR in Preferences.'});
   if(req.url==='/api/hv/calibration'){
    if(!live)return reply(200,{mode:'simulation'});
    const {ip}=config({ip:b.ip,port:80});
    try{
     return reply(200,{calibration:await readKekCalibration(ip)});
    }catch(error){
     return reply(502,{error:'KEK calibration read failed: '+error.message});
    }
   }
   if(req.url==='/api/hv/write'){
    const command=kekVoltageCommand(b.channel,b.voltage);
    if(!live)return reply(200,{mode:'simulation'});
    const target=hvTarget(b.ip,b.port);
    if(hvWrite)return reply(409,{error:'Another KEK voltage write is in progress'});
    hvWrite=Promise.allSettled([temperaturePoll,...[...hvReads.values()].map(snapshot=>snapshot.result)])
     .then(()=>writeAndReadKekVoltage(target,command));
    try{
     const voltageV=await hvWrite;
     publish('hv:'+b.channel,{target,voltageV});
     return reply(200,{mode:'live',channel:b.channel,voltageV});
    }catch(error){
     return reply(502,{error:'KEK voltage not verified: '+error.message});
    }finally{
     hvWrite=null;
    }
   }
   if(req.url==='/api/hv/read'){
    if(!live)return reply(200,{mode:'simulation'});
    const target=hvTarget(b.ip,b.port);
    lastHvTarget=target;
    const key=JSON.stringify(target);
    let snapshot=hvReads.get(key);
    if(!snapshot){
     const updates=new Map();
     const listeners=new Set();
     const result=Promise.allSettled([temperaturePoll,hvWrite]).then(()=>readKekHv(target,(name,reading)=>{
      updates.set(name,reading);
      publish('hv:'+name,{target,...reading});
      for(const listener of listeners)listener(name,reading);
     })).finally(()=>hvReads.delete(key));
     snapshot={updates,listeners,result};
     hvReads.set(key,snapshot);
    }
    if(b.progress===true){
     res.writeHead(200,{'Content-Type':'application/x-ndjson','Cache-Control':'no-store'});
     res.flushHeaders();
     const send=event=>{
      if(!res.destroyed)res.write(JSON.stringify(event)+'\n');
     };
     const update=(name,reading)=>send({name,...reading});
     for(const [name,reading] of snapshot.updates)update(name,reading);
     snapshot.listeners.add(update);
     res.once('close',()=>snapshot.listeners.delete(update));
     try{
      await snapshot.result;
      send({done:true});
     }catch(error){
      send({error:'KEK crate read failed: '+error.message});
     }finally{
      snapshot.listeners.delete(update);
      res.end();
     }
     return;
    }
    try{
     return reply(200,{mode:'live',channels:await snapshot.result});
    }catch(error){
     return reply(502,{error:'KEK crate read failed: '+error.message});
    }
   }
   if(Object.hasOwn(b,'parameters'))b.parameters=withSecondEjectionWidth(b.parameters);
   if(req.url==='/api/timing-default'){
    const {name,value:submitted}=b??{};
    const value=roundTimingInput(name,submitted);
    const valid=name==='alignRF' ? typeof value==='boolean'
     : ['vetoR','vetoT'].includes(name) ? value===null||Number.isFinite(value)
     : (name==='shuntingDelay'||(Object.hasOwn(seed.parameters,name)&&!['Ma','rfoff2eje','x1','extra'].includes(name)))&&Number.isFinite(value);
    if(typeof name!=='string'||!valid)return reply(400,{error:'Invalid Timing Controls field or value.'});
    if(busy)return reply(409,{error:'Another device or settings transaction is running. Press Enter to retry.'});
    busy=true;
    try{
     await persistSettings({...settings,[timingDefaultsKey]:{...timingDefaults(),[name]:value}});
     publishTiming();
     return reply(200,{name,value});
    }finally{busy=false;}
   }
   if(req.url==='/api/rf-wait'){
    if(!Number.isFinite(b.rf2acc))throw Error('Enter a finite FT RF Settle Time value');
    if(busy)return reply(409,{error:'Another device or settings transaction is running'});
    const field=live||!settings.simulationParameters ? 'parameters' : 'simulationParameters';
    const startup={...(settings[field]??seed.parameters),rf2acc:b.rf2acc};
    const updated={...parameters,rf2acc:b.rf2acc};
    preview(startup);
    preview(updated);
    busy=true;
    try{
     await persistSettings({...settings,[field]:startup});
     parameters=updated;
     publishTiming();
     return reply(200,{rf2acc:b.rf2acc});
    }finally{busy=false;}
   }
   if(req.url==='/api/timing-preview')return reply(200,preview(b.parameters));
   if(req.url==='/api/calculate'||req.url==='/api/save'){
    if(b.profile==='bn2-veto'&&req.url==='/api/calculate'){
     validateParameters(b.parameters,{bn2Veto:true});
     return reply(200,previewBN2VetoRegisters(b.parameters,b.clockMHz));
    }
    if(b.profile!==undefined&&b.profile!=='basic')throw Error('Unsupported profile for this operation');
    if(busy)return reply(409,{error:'Another device or settings transaction is running'});
    const result=preview(b.parameters);
    if(req.url==='/api/save'){
     busy=true;
     try{await saveSettings(b.parameters);}finally{busy=false;}
    }
    parameters={...b.parameters};
    publishTiming();
    return reply(200,result);
   }
   if(req.url==='/api/stage'&&b.profile!==undefined&&b.profile!=='basic')throw Error('Only the basic profile can be staged');
   const target=config(b),key=JSON.stringify(target);
   if(busy)return reply(409,{error:'Another device transaction is running'});
   busy=true;
   try {
    if(req.url==='/api/stage') {
     const words=compile(b);if(b.ack!==true)throw Error('Confirm base profile and routing before staging');
     const candidate=preview(b.parameters===undefined ? parameters : b.parameters);
     const matches=b.ticks.every((tick,slot)=>tick===candidate.ticks[slot]);
     if(!matches&&b.parameters!==undefined)throw Error('Timing values do not match the submitted parameters');
     staged=null;
     controlUpdates.delete('fpga-readback');
     publish('fpga-stage',{target,revision:randomUUID()});
     await writeTimingWords(target,words);
     staged={id:randomUUID(),key,words,ticks:b.ticks,verified:false};
     let message='Writes acknowledged.';
     if(matches){
      try{
       await saveSettings(candidate.parameters,{sent:true});
       parameters={...candidate.parameters};
       publishTiming();
       message='Writes acknowledged and parameters saved for restart.';
      }catch(error){
       message=`Writes acknowledged, but saving parameters failed (${error.code??error.message}).`;
      }
     }else{
      message='Writes acknowledged. These raw ticks have no matching parameters to save.';
     }
     let verificationError;
     if(b.verifyReadback===true){
      try{
       await verifyTimingWords(target,words);
       staged.verified=true;
      }catch(error){
       verificationError=error.message;
      }
     }else{
      message+=' Click Read FPGA to verify and enable Activate (Z00).';
     }
     return reply(200,{id:staged.id,message,verified:staged.verified,verificationError});
    }
    if(req.url==='/api/read') {
     if(b.explicitRead!==true)throw Error('Read requires explicit Read action');
     if(staged)staged.verified=false;
     const values=await run(target,addresses.map(a=>`R${hex(a,2)}\r\n`));const words=Object.fromEntries(addresses.map((a,i)=>[a,values[i]]));
     const matches=!!staged&&staged.key===key&&staged.words.every(w=>words[w.address]===w.value);
     if(matches)staged.verified=true;
     const durations=durationsFromTicks(chartFromReadback(words,seed.outputs).ticks);
     publish('fpga-readback',{...target,mode:live?'LIVE HARDWARE':'SIMULATION',timestamp:Date.now(),words});
    return reply(200,{words,durations,verified:matches,id:matches?staged.id:null,message:'Staged memory read; does not establish active output state.'});
    }
    if(!staged||staged.key!==key||staged.id!==b.id||!staged.verified||b.confirm!=='ACTIVATE')throw Error('Write and verify timings for this target, then confirm ACTIVATE');
    const {ticks}=staged;
    staged=null;
    controlUpdates.delete('fpga-readback');
    publish('fpga-stage',{target,revision:randomUUID()});
    await activateTiming(target,ticks);
    return reply(200,{message:'Z00 sent once. Activation effect/completion is not verified.'});
   }finally{busy=false;}
  }catch(e){reply(e.httpStatus??400,{error:e.message,code:e.code||'REQUEST_ERROR',details:e.details});}
  finally{if(changing)pendingChanges--;}
 });
 server.on('close',scan.close);
 if(live){
  let afgTimer;
  server.on('listening',()=>{
   void pollAfgs();
   afgTimer=setInterval(pollAfgs,5*60*1000).unref();
  });
  server.on('close',()=>clearInterval(afgTimer));
 }
 if(live&&logMcs){
  server.on('listening',mcsMonitor.start);
  server.on('close',mcsMonitor.stop);
 }
 if(live&&logTemperatures){
  server.on('listening',()=>{
   void pollTemperatures();
   temperatureTimer=setInterval(pollTemperatures,30000);
   temperatureTimer.unref();
  });
  server.on('close',()=>clearInterval(temperatureTimer));
 }
 return server;
}
export function defaultBindHost(interfaces=networkInterfaces(),platform=process.platform){
 if(platform==='linux'){
  for(const [name,addresses] of Object.entries(interfaces)){
   if(!/^(eth\d+|en[a-z0-9]+)$/.test(name))continue;
   const address=addresses.find(entry=>entry.family==='IPv4'&&!entry.internal);
   if(address)return address.address;
  }
 }
 return '127.0.0.1';
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
 const host=process.env.HOST?.trim()||defaultBindHost();
 const configuredPort=process.env.PORT?.trim();
 let port=Number(configuredPort||80);
 if(!Number.isInteger(port)||port<1||port>65535){console.error('PORT must be an integer from 1 to 65535.');process.exit(1);}
 const live=process.env.MRTOF_LIVE!=='0';
 const nasAdminPort=Number(process.env.MRTOF_NAS_ADMIN_PORT||0);
 if(!Number.isInteger(nasAdminPort)||nasAdminPort<0||nasAdminPort>65535||
    (nasAdminPort&&(process.platform!=='linux'||nasAdminPort===port))){
  console.error('MRTOF_NAS_ADMIN_PORT must be a separate port from 1 to 65535 on Linux.');
  process.exit(1);
 }
 const server=createApp({live,logTemperatures:true,logMcs:true,host,nasAdminPort});
 if(nasAdminPort){
  const nasAdmin=http.createServer(server.listeners('request')[0]);
  nasAdmin.on('error',error=>console.error('NAS setup port unavailable: '+error.message));
  server.once('listening',()=>nasAdmin.listen(nasAdminPort,'127.0.0.1'));
  server.once('close',()=>nasAdmin.close());
 }
 server.on('error',error=>{
  if(!configuredPort&&port===80&&['EADDRINUSE','EACCES','EPERM'].includes(error.code)){
   console.warn(`Port 80 is unavailable on ${host} (${error.code}). Trying port 8081.`);
   port=8081;
   server.listen(port,host);
   return;
  }
  console.error(`Unable to start MRTOF on ${host}:${port}: ${error.message}`);
  process.exitCode=1;
 });
 server.once('listening',()=>{
  const urlHost=host.includes(':') ? `[${host}]` : host;
  console.log(`MRTOF http://${urlHost}:${server.address().port} — ${live?'LIVE':'SIMULATION'}`);
  console.log('Use `MRTOF_LIVE=0 npm start` to run in simulation mode.');
 });
 server.listen(port,host);
}
