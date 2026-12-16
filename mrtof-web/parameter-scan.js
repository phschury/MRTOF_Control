import {setTimeout as delay} from 'node:timers/promises';
import {openScanFile,analyzeScanPoint} from './scan-results.js';
import {randomUUID} from 'node:crypto';
import {minimumScanStep, scanParameters, scanBounds, trapDacPhases} from './public/trap-voltages.js';

export function scanPlan(input, preferences) {
  const {type, selection, parameter, lower, upper, step, seconds, initialFrequency} = input ?? {};
  const validSelection = type === 'dc' ? trapDacPhases.some(([phase]) => phase === selection)
    : type === 'rf' && ['analyte','flat','reference'].includes(selection);
  const field = validSelection && scanParameters(type, selection).find(item => item.id === parameter);
  if (!field) throw Error('Select a valid scan parameter.');
  const {min, max, error} = scanBounds(parameter, preferences, initialFrequency);
  if (error) throw Error(error);
  if (![lower, upper, step, seconds].every(Number.isFinite)) throw Error('Enter all four scan values.');
  if (lower < min || upper > max || lower >= upper) throw Error('Choose increasing limits within the allowed range.');
  const minimum = minimumScanStep(field.unit);
  if (step < minimum) throw Error('Minimum step size is ' + minimum + ' ' + field.unit + '.');
  if (seconds <= 0) throw Error('Time per step must be positive.');
  // Subtracting nearby MHz endpoints can lose precision at 1 Hz spacing.
  const tolerance = 4 * Number.EPSILON * Math.max(Math.abs(lower), Math.abs(upper), upper - lower);
  const count = 1 + Math.floor((upper - lower + tolerance) / step);
  const dwell = seconds * 1000;
  const settling = input.settling === undefined ? 0.5 : input.settling;
  if(!Number.isFinite(settling)||settling<0||settling*1000>2147483647)throw Error('Enter a valid nonnegative settling time.');
  if (count < 2) throw Error('Step size exceeds the scan range.');
  if (!Number.isSafeInteger(count) || lower + step === lower || dwell < 1 ||
      dwell > 2147483647) throw Error('Scan resolution or duration exceeds the scan limits.');
  const group = type === 'dc' ? trapDacPhases.find(([phase]) => phase === selection)[1]
    : selection[0].toUpperCase() + selection.slice(1);
  return {label: group + ' · ' + field.label, unit: field.unit, lower, upper, step, dwell, count, settling: settling*1000};
}

const firstSettleMs=5000;

// The first settle is a one-time cost. Learn read, write and fit overhead
// from completed points without charging later points for that first wait.
export function estimateScanMs(plan,completed,elapsedMs){
 const {count,dwell,settling}=plan;
 if(!completed)return firstSettleMs+count*dwell+(count-1)*settling;
 const typical=Math.max(dwell+settling,(elapsedMs-firstSettleMs+settling)/completed);
 return (count-completed)*typical;
}

export function createScanner(publish,{wait=delay,fitter,openFile=openScanFile}={}){
 let state={revision:0,running:false};
 let controller,task;
 function update(changes){
  state={...state,...changes,revision:state.revision+1};
  publish(state);
  return state;
 }
 async function run(input,settings,plan,devices,signal){
  let previous,file,changed=false,failed='',reason='complete',geometry;
  const pause=ms=>wait(ms,undefined,{signal});
  async function read(operation,beforeRetry){
   for(let attempt=1;attempt<=3;attempt++){
    signal.throwIfAborted();
    if(attempt>1&&beforeRetry)await beforeRetry();
    try{
     const data=await operation();
     signal.throwIfAborted();
     return data;
    }catch(error){
     signal.throwIfAborted();
     const message='MCS read failed ('+attempt+'/3): '+error.message;
     if(attempt===3)throw Error(message);
     update({alert:message+' Retrying…'});
     await pause(500);
     update({alert:null});
    }
   }
  }
  async function poll(){
   const current=await read(devices.status);
   if(!current.running)throw Error('MCS is idle or stopping. Start acquisition before scanning.');
   if(previous&&(current.runtimeMs<previous.runtimeMs||current.sweeps<previous.sweeps))
    throw Error('MCS acquisition restarted during scan.');
   previous=current;
   return current;
  }
  async function checkSettings(){
   const next=await read(devices.settings);
   if(geometry&&JSON.stringify(next)!==JSON.stringify(geometry))throw Error('MCS filename or spectrum settings changed during scan.');
   geometry=next;
  }
  async function sample(){
   await checkSettings();
   let status=await poll();
   // Re-anchor the sweep and runtime to the successful read after a timeout.
   const spectrum=await read(()=>devices.spectrum(geometry),async()=>{status=await poll();});
   await poll();
   return {status,spectrum};
  }
  try{
   await poll();
   await checkSettings();
   const rf=await devices.prepare();
   signal.throwIfAborted();
   file=await openFile(input,settings,plan,{...plan,rf,filename:geometry.filename},signal);
   const started=performance.now();
   update({path:file.path,estimatedEndMs:Date.now()+estimateScanMs(plan,0,0)});
   for(let index=0;index<plan.count;index++){
    signal.throwIfAborted();
    const value=Math.min(plan.upper,Number((plan.lower+index*plan.step).toPrecision(15)));
    update({value,point:index+1,phase:'Checking MCS',remaining:null});
    const temp=await devices.temperature().catch(()=>null);
    await poll();
    changed=true;
    await devices.write(value);
    signal.throwIfAborted();
    update({phase:'Settling'});
    await pause(index===0?firstSettleMs:plan.settling);
    const start=await sample();
    const deadline=performance.now()+plan.dwell;
    const countdown=plan.dwell>5000;
    update({phase:'Accumulating',remaining:countdown?Math.ceil(plan.dwell/1000):null});
    if(countdown){
     const timer=setInterval(()=>update({remaining:Math.max(0,Math.ceil((deadline-performance.now())/1000))}),1000);
     try{await pause(plan.dwell);}finally{clearInterval(timer);}
    }else await pause(plan.dwell);
    update({remaining:null,phase:'Reading ROI'});
    const end=await sample();
    update({phase:'Fitting'});
    const row=await analyzeScanPoint(value,start.status,end.status,start.spectrum,end.spectrum,temp,fitter);
    signal.throwIfAborted();
    await file.append(row);
    const remaining=estimateScanMs(plan,index+1,performance.now()-started);
    update({rows:[...state.rows,row],estimatedEndMs:Date.now()+remaining});
   }
  }catch(error){
   if(signal.aborted&&error.name==='AbortError')reason='stopped';
   else failed=error.message;
  }finally{
   let restoredValue=null;
   update({estimatedEndMs:null,phase:changed?'Restoring original setting':'Finishing',remaining:null,alert:null});
   if(changed){
    try{restoredValue=await devices.restore()??null;}
    catch(error){failed+=' Could not restore original setting: '+error.message;}
   }
   try{await file?.close();}catch(error){failed+=' File close failed: '+error.message;}
   update({running:false,value:restoredValue,reason:failed?'error':reason,alert:failed||null,phase:null});
  }
  return state;
 }
 function start(input,settings,plan,devices){
  controller=new AbortController();
  // Keep the accepted settings alongside the scan, separate from each tab's draft.
  const configuration={
   type:input.type,selection:input.selection,parameter:input.parameter,
   lower:plan.lower,upper:plan.upper,step:plan.step,seconds:plan.dwell/1000,settling:plan.settling/1000,
   initialFrequency:input.parameter.endsWith('-frequency')?input.initialFrequency:null,
   folder:input.folder,filename:input.filename,defaultFolder:input.defaultFolder===true,
   defaultFilename:input.defaultFilename===true,
  };
  const initial=update({configuration,id:randomUUID(),estimatedEndMs:Date.now()+estimateScanMs(plan,0,0),running:true,reason:null,alert:null,rows:[],path:null,
   parameter:input.parameter,label:plan.label,unit:plan.unit,lower:plan.lower,upper:plan.upper,count:plan.count,
   value:plan.lower,point:1,phase:'Preparing',remaining:null,mode:plan.mode});
  task=run(input,settings,plan,devices,controller.signal);
  return initial;
 }
 function stop(){
  controller?.abort();
  return task;
 }
 return {start,stop,state:()=>state,close:stop};
}
