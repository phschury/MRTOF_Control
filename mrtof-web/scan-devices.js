import {readScanStatus,readScanSettings,readScanRoi} from './mcs.js';
import {readTrapDacChannel,trapDacReadPlan} from './trap-dac.js';
import {trapVoltageCounts,trapReadbackDiffers,scanBounds} from './public/trap-voltages.js';
import {writeScanAfg,allowedAmplitude} from './afg.js';
import {readMrtofTemperature,TEMPERATURE_MONITOR_PORT} from './temperature-monitor.js';
import {config} from './protocol.js';

export function liveScanDevices(input,plan,{prefs,target,trapSource,readRf,dacWriter,
 dacReader=readTrapDacChannel,rfWriter=writeScanAfg,temperatureReader=readMrtofTemperature}){
 if(!target)throw Error('Configure the MCS before scanning.');
 const {parameter,selection:trap}=input;
 let original,write;
 async function prepare(){
  const rf=await readRf();
  if(input.type==='dc'){
   const source=trapSource();
   if(!source)throw Error('Configure the trap DAC first.');
   const address=trapDacReadPlan(source.connections).find(row=>row.fieldId===parameter);
   if(!address)throw Error('No DAC channel assigned to this field.');
   const args=[source.target,address.dac,address.channel];
   trapVoltageCounts(plan.lower);
   trapVoltageCounts(plan.step);
   original=await dacReader(...args);
   const {min,max}=scanBounds(parameter,prefs);
   if(!Number.isFinite(original)||original<min||original>max)throw Error('Original DAC value is outside the configured limits.');
   write=async value=>{
    const requested=trapVoltageCounts(value)/100;
    const result=await dacWriter(...args,requested);
    if(result?.setpoint!==requested||!Number.isFinite(result.readback)||trapReadbackDiffers(result.readback,requested))
     throw Error('Trap DAC readback mismatch at '+requested+' V.');
   };
  }else{
   const data=rf[trap];
   if(!data||data.error||!data.outputActive||!/^SIN(E|USOID(AL)?)?$/.test(data.waveform))
    throw Error(data?.error||'Select a configured, active sine-wave AFG.');
   const kind=parameter.endsWith('-frequency')?'frequency':parameter.endsWith('-phase')?'phase':'amplitude';
   const source={ip:prefs[trap+'AfgIP'],model:prefs[trap+'AfgModel'],channel:Number(prefs[trap+'AfgChannel'])};
   if(kind!=='phase'&&data.amplitudeUnit!=='VPP')throw Error('Select Vpp on the AFG before scanning.');
   if(kind==='frequency'){
    original=data.frequencyHz/1e6;
    const {min,max}=scanBounds(parameter,prefs,original);
    if(!original||plan.lower<=0||plan.lower<min||plan.upper>max)throw Error('Scan must be within 100 kHz of the current AFG frequency.');
   }else if(kind==='amplitude'){
    original=data.amplitude;
    if(original<0.01||!allowedAmplitude(prefs,trap,original))
     throw Error('Original amplitude must be in Vpp and within configured limits.');
   }else{
    original=data.phaseDeg;
    if(!data.burst||!Number.isFinite(original)||Math.abs(original)>360)throw Error('Cannot read the original burst phase.');
   }
   write=value=>rfWriter(source,kind,value);
  }
  return rf;
 }
 return {prepare,write:value=>write(value),restore:async()=>{await write(original);return original;},
  status:()=>readScanStatus(target),settings:()=>readScanSettings(target),
  spectrum:settings=>readScanRoi(target,plan.channel,plan.roi,settings),
  async temperature(){
   if(!prefs.temperatureMonitorIP)return null;
   const end=Date.now()-1000;
   return temperatureReader(config({ip:prefs.temperatureMonitorIP,port:Number(prefs.temperatureMonitorPort)||TEMPERATURE_MONITOR_PORT}),end-1000,end);
  }};
}

export function simulatedScanDevices(input,plan){
 const started=performance.now();
 const counts=Array(101).fill(0);
 const fallback=input.parameter.endsWith('-frequency')?input.initialFrequency:
  input.parameter.endsWith('-v-afg')?0.1:0;
 const original=Number.isFinite(input.simulatedOriginal)?input.simulatedOriginal:fallback;
 let value=original,baseline=true;
 const width=(plan.roi[1]-plan.roi[0])*10;
 return {
  async prepare(){
   return Object.fromEntries(['flat','analyte','reference'].map(trap=>[trap,{
    frequencyHz:1e6*(input.parameter===trap+'-frequency'?original:1),
    amplitude:input.parameter===trap+'-v-afg'?original:0.1,amplitudeUnit:'VPP',
    phaseDeg:input.parameter===trap+'-phase'?original:0,burst:true,outputActive:true}]));
  },
  async status(){
   const runtimeMs=performance.now()-started;
   return {running:true,time:new Date().toISOString(),runtimeMs,sweeps:Math.floor(runtimeMs)};
  },
  async settings(){return {filename:'SIMULATION.mpa'};},
  async temperature(){return {temperatureC:22+0.05*Math.sin((performance.now()-started)/5000),temperatureSigmaC:0.01};},
  async write(next){value=next;baseline=true;},
  async restore(){value=original;return value;},
  async spectrum(){
   if(!baseline){
    const fraction=(value-plan.lower)/(plan.upper-plan.lower);
    for(let i=0;i<counts.length;i++){
     const d=(i-45-10*fraction)/(5+fraction);
     const tail=d<0?1.3:1.7;
     const exponent=Math.abs(d)>tail?tail*(tail/2-Math.abs(d)):-d*d/2;
     counts[i]+=Math.round((100+100*fraction)*plan.dwell/1000*Math.exp(exponent));
    }
   }
   baseline=false;
   return {counts:[...counts],firstBinTimeNs:plan.roi[0]*1000,binWidthNs:width};
  },
 };
}
