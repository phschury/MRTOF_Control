import http from 'node:http';
import {readKekHv,readKekTemperatures,readKekCalibration} from './kek-hv.js';
import {readFile,writeFile,rename,unlink} from 'node:fs/promises';
import {readFileSync,existsSync} from 'node:fs';
import {calculate} from './public/calculator.js';
import {durationsFromTicks} from './public/durations.js';
import {chartFromReadback} from './public/readback.js';
import {previewBN2VetoRegisters} from './bn2-veto.js';
import {randomUUID} from 'node:crypto';
import {networkInterfaces} from 'node:os';
import {fileURLToPath} from 'node:url';
import {addresses,hex,config,compile,exchange} from './protocol.js';
const deviceFields=['ip','port','mrtofHvIP','mrtofHvPort','dacIP','dacPort','steererIP','steererPort','mcsIP','mcsPort'];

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

export function createApp({live=false,logTemperatures=false,transport=exchange,settingsFile=new URL('./settings.json',import.meta.url),host='127.0.0.1'}={}) {
 const urlHost=host.includes(':') ? `[${host}]` : host;
 const allowedHosts=new Set(['127.0.0.1','localhost',urlHost.toLowerCase()]);
 const seed=JSON.parse(readFileSync(new URL('./public/seed.json',import.meta.url)));
 let settings=existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile)) : {};
 for(const field of ['parameters','simulationParameters','lastSentParameters','lastSimulatedParameters']){
  if(Object.hasOwn(settings,field))settings[field]=migrateParameters(settings[field]);
 }
 const startupParameters=()=>(live ? settings.parameters : settings.simulationParameters??settings.parameters)??seed.parameters;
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
   }else delete next.simulationParameters;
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
  const optional=bn2Veto ? [] : ['alignRF','vetoR','vetoT'];
  const valid=input&&Object.keys(input).every(name=>parameterNames.includes(name)||optional.includes(name))&&
   (!Object.hasOwn(input,'alignRF')||typeof input.alignRF==='boolean')&&parameterNames.every(name=>{
   const value=input[name];
   if(bn2Veto&&name==='extra'){
    return Array.isArray(value)&&value.length>=6&&value.every(Number.isFinite);
   }
   return Number.isFinite(value);
  });
  if(!valid)throw Error(bn2Veto
   ? `BN2-veto requires the ${parameterNames.length} timing fields, with at least six finite numbers in extra`
   : `All ${parameterNames.length} finite numeric parameters are required. alignRF must be a boolean when supplied`);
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
 const token=randomUUID(),memory=new Map(addresses.map(a=>[a,0]));let busy=false,staged=null;
 const hvReads=new Map(),temperatureHistory=new Map();
 let temperaturePoll,temperatureTimer,lastHvTarget;
 const hvTarget=(ip,port)=>config({ip,port:port===80 ? 5001 : port??5001});
 const configuredHvTarget=()=>{
  const preferences=settings.devicePreferences;
  if(!preferences?.mrtofHvIP)return preferences ? null : lastHvTarget;
  return hvTarget(preferences.mrtofHvIP,preferences.mrtofHvPort ? Number(preferences.mrtofHvPort) : undefined);
 };
 async function pollTemperatures(){
  if(!live||!logTemperatures||temperaturePoll||hvReads.size)return;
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
 const server=http.createServer(async(req,res)=>{
  const reply=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
  try {
   const requestHost=(req.headers.host||'').toLowerCase().replace(/:\d+$/,'');
   if(!allowedHosts.has(requestHost))return reply(403,{error:'Host header does not match the configured server'});
   if(req.method==='GET') {
    if(req.url==='/api/parameters')return reply(200,preview(parameters));
    if(req.url==='/api/parameters?restore=1'){
     const sent=lastSentParameters();
     const local=startupParameters();
     return reply(200,{
      ...preview(sent??local),
      restoredSent:!!sent,
      lastSentAt:live ? settings.lastSentAt : settings.lastSimulatedAt,
      localRfWait:local.rf2acc,
     });
    }
    if(req.url==='/api/session')return reply(200,{token,mode:live?'LIVE HARDWARE':'SIMULATION',devicePreferences:settings.devicePreferences??null});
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
    const files={'/':'index.html','/mrtof-voltages.js':'mrtof-voltages.js','/mrtof-voltages.css':'mrtof-voltages.css','/mrtof-electrodes.png':'mrtof-electrodes.png','/mrtof-hv-panel.png':'mrtof-hv-panel.png','/durations.js':'durations.js','/readback.js':'readback.js','/timing-plot.js':'timing-plot.js','/vendor/plotly/plotly-basic.min.js':'vendor/plotly/plotly-basic.min.js','/calculator.js':'calculator.js','/app.js':'app.js','/style.css':'style.css','/seed.json':'seed.json','/acquisition-panel.js':'acquisition-panel.js','/acquisition.js':'acquisition.js','/nubase_4.mas20.txt':'nubase_4.mas20.txt'};
    if(!files[req.url])return reply(404,{error:'Not found'});
    const data=await readFile(new URL('./public/'+files[req.url],import.meta.url));res.writeHead(200,{'Content-Type':req.url.endsWith('.js')?'text/javascript':req.url.endsWith('.css')?'text/css':req.url.endsWith('.json')?'application/json':req.url.endsWith('.png')?'image/png':req.url.endsWith('.txt')?'text/plain; charset=utf-8':'text/html','Content-Security-Policy':"default-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'",'Cache-Control':'no-store'});return res.end(data);
   }
   if(req.method!=='POST'||!['/api/device-preferences','/api/hv/calibration','/api/hv/read','/api/stage','/api/read','/api/activate','/api/calculate','/api/timing-preview','/api/save','/api/rf-wait'].includes(req.url))return reply(404,{error:'Not found'});
   if(req.headers['x-mrtof-token']!==token||!req.headers['content-type']?.startsWith('application/json'))return reply(403,{error:'Invalid session token or content type. Refresh this page if the server was restarted.'});
   let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>20000)throw Error('Request too large');}const b=JSON.parse(raw);
   if(req.url==='/api/device-preferences'){
    if(b?.importBrowserSettings===true&&settings.devicePreferences){
     return reply(200,{devicePreferences:settings.devicePreferences});
    }
    if(!b?.devicePreferences||!deviceFields.every(field=>typeof b.devicePreferences[field]==='string')){
     return reply(400,{error:'Enter IP and port settings for each device. Unused fields may be blank.'});
    }
    const devicePreferences=Object.fromEntries(deviceFields.map(field=>[field,b.devicePreferences[field].trim()]));
    if(busy)return reply(409,{error:'Another device or settings transaction is running. Try saving again.'});
    busy=true;
    try{
     await persistSettings({...settings,devicePreferences});
     void pollTemperatures();
     return reply(200,{devicePreferences});
    }finally{busy=false;}
   }
   if(req.url==='/api/hv/calibration'){
    if(!live)return reply(200,{mode:'simulation'});
    const {ip}=config({ip:b.ip,port:80});
    try{
     return reply(200,{calibration:await readKekCalibration(ip)});
    }catch(error){
     return reply(502,{error:'KEK calibration read failed: '+error.message});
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
     const result=Promise.resolve(temperaturePoll).then(()=>readKekHv(target,(name,reading)=>{
      updates.set(name,reading);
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
    parameters={...b.parameters};return reply(200,result);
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
     await run(target,words.map(w=>`W${hex(w.address,2)}${hex(w.value,4)}\r\n`));
     staged={id:randomUUID(),key,words,verified:false};
     let message='Writes acknowledged. Press Read to verify.';
     if(matches){
      try{
       await saveSettings(candidate.parameters,{sent:true});
       message='Writes acknowledged and parameters saved for restart. Press Read to verify.';
      }catch(error){
       message=`Writes acknowledged, but saving parameters failed (${error.code??error.message}). Press Read to verify.`;
      }
     }else{
      message='Writes acknowledged. These raw ticks have no matching parameters to save. Press Read to verify.';
     }
     return reply(200,{id:staged.id,message});
    }
    if(req.url==='/api/read') {
     if(b.explicitRead!==true)throw Error('Read requires explicit Read action');
     if(staged)staged.verified=false;
     const values=await run(target,addresses.map(a=>`R${hex(a,2)}\r\n`));const words=Object.fromEntries(addresses.map((a,i)=>[a,values[i]]));
     const matches=!!staged&&staged.key===key&&staged.words.every(w=>words[w.address]===w.value);
     if(matches)staged.verified=true;
     const durations=durationsFromTicks(chartFromReadback(words,seed.outputs).ticks);
    return reply(200,{words,durations,verified:matches,id:matches?staged.id:null,message:'Staged memory read; does not establish active output state.'});
    }
    if(!staged||staged.key!==key||staged.id!==b.id||!staged.verified||b.confirm!=='ACTIVATE')throw Error('Stage, explicitly Read and verify this target, then confirm ACTIVATE');
    staged=null;await run(target,['Z00\r\n']);return reply(200,{message:'Z00 sent once. Activation effect/completion is not verified.'});
   }finally{busy=false;}
  }catch(e){reply(400,{error:e.message,code:e.code||'REQUEST_ERROR',details:e.details});}
 });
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
 const server=createApp({live,logTemperatures:true,host});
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
