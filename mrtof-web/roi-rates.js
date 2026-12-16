import {randomUUID} from 'node:crypto';

import {parseIonLabel,ionLabelKey,lookupIon,predictSpectrumIon} from './public/acquisition.js';

function nameKey(name){
 try{
  const {formula,charge}=parseIonLabel(name);
  if(formula.split(/[:;]/).every(term=>/^\d*[a-z]{1,3}\d+[a-z]?$/i.test(term.trim())))
   return 'ion:'+ionLabelKey(formula,charge);
 }catch{
  // Free-text ROI names need not follow the ion notation.
 }
 return 'text:'+name.toLowerCase();
}

const colors=['#00796b','#b03b75','#5446ba','#b55400','#1471af','#637c12'];
function sample(spectrum,range,tag){
 const {firstBinTimeNs,binWidthNs}=spectrum;
 const counts=(spectrum.channel===tag?spectrum:spectrum.overlay)?.counts;
 if(!counts)return null;
 let total=0,valid=0;
 const missing=[];
 const start=Math.max(0,Math.floor((range[0]*1000-firstBinTimeNs)/binWidthNs));
 for(let i=start;i<counts.length;i++){
  const x=(firstBinTimeNs+i*binWidthNs)/1000;
  if(x>range[1])break;
  if(x<range[0])continue;
  if(Number.isFinite(counts[i])&&counts[i]>=0){total+=counts[i];valid++;}
  else missing.push(i);
 }
 return valid?{total,coverage:missing.join(','),time:Date.parse(spectrum.readAt)}:null;
}

function dominantTag([a,b],fallback){
 if(a&&b&&a.coverage===b.coverage){
  if(a.total>9*b.total)return 0;
  if(b.total>9*a.total)return 1;
 }
 return fallback;
}

export function analysisTag(spectrum,range,fallback){
 if(!spectrum?.overlay || spectrum.overlay.counts?.length!==spectrum.counts.length)return fallback;
 const bounds=range??[-Infinity,Infinity];
 return dominantTag([0,1].map(tag=>sample(spectrum,bounds,tag)),fallback);
}

export function createRoiRates(){
 let geometry,sourceId,state,lastTime,runtime,serial=0;
 const rows=[];
 // Named windows are in absolute ToF units. Keep the measured points
 // across runs, but never subtract counts from different acquisitions.
 function resetBaselines(){
  state=null;
  runtime=lastTime=null;
  for(const row of rows)row.previous=null;
 }
 function update(next,key){
  const s=next.spectrum;
  if(!s){resetBaselines();return;}
  if(key!==geometry){
   resetBaselines();
   geometry=key;
   sourceId=randomUUID();
  }
  state=next;
  const time=Date.parse(s.readAt);
  if(!Number.isFinite(time)||time===lastTime)return;
  const times=[s.runtimeAtStartMs,s.runtimeMs].filter(Number.isFinite);
  const restart=runtime!=null&&times.some(t=>t<runtime);
  runtime=times.at(-1)??runtime;
  lastTime=time;
  for(const row of rows){
   const current=sample(s,row.range,row.tag),prev=row.previous;
   const comparable=!restart&&prev&&current&&time>prev.time&&current.coverage===prev.coverage&&current.total>=prev.total;
   row.x.push(time);
   // The histograms are cumulative. Only new events contribute to
   // the Poisson counting uncertainty of this interval.
   const counts=comparable?current.total-prev.total:null;
   const seconds=comparable?(time-prev.time)/1000:null;
   row.y.push(comparable?counts/seconds:null);
   row.rateSigma.push(comparable?Math.sqrt(counts)/seconds:null);
   if(row.x.length>10000){row.x.shift();row.y.shift();row.rateSigma.shift();}
   row.previous=current;
  }
 }
 // Changing Analyze promotes the cached overlay. It is not a new read
 // and must not re-establish a baseline invalidated by Start.
 function selectChannel(channel){
  if(state)state={...state,channel};
 }
 function checkName(name,tag,except){
  const key=nameKey(name);
  const existing=rows.find(row=>row!==except&&row.tag===tag&&nameKey(row.name)===key);
  if(existing)throw Error('An ROI named “'+existing.name+'” already exists on TAG'+tag+'. Choose a different name.');
 }
 function add(range,name,selectedTag){
  if(selectedTag!==undefined&&![0,1].includes(selectedTag))throw Error('Invalid rate ROI TAG.');
  const {spectrum,channel}=state;
  const samples=[0,1].map(tag=>sample(spectrum,range,tag));
  const tag=selectedTag??dominantTag(samples,channel);
  checkName(name,tag);
  rows.push({id:randomUUID(),range:[...range],name,tag,color:colors[serial++%colors.length],previous:samples[tag],x:[],y:[],rateSigma:[]});
 }
 function switchTag(row){
  checkName(row.name,1-row.tag,row);
  row.tag=1-row.tag;
  row.previous=state?.spectrum?sample(state.spectrum,row.range,row.tag):null;
  row.x=[];row.y=[];row.rateSigma=[];
 }
 function recenter(expectedSource,{masses,timingReference,acquisitionDefaults,mcsEjectionTimes},widthNs){
  if(widthNs!==undefined&&(!Number.isFinite(widthNs)||widthNs<=0))throw Error('Enter a positive ROI width in ns.');
  if(!state?.spectrum||expectedSource!==sourceId)throw Error('Spectrum changed. Try Update ROI again.');
  const moves=[],roles=new Set();
  for(const row of rows){
   let ion;
   try{
    const {formula,charge}=parseIonLabel(row.name);
    ion=lookupIon(masses,formula,charge);
   }catch{
    continue; // Free-text labels have no predicted position.
   }
   const {tof,acquisitionRole}=predictSpectrumIon(masses,ion,row.tag,timingReference,acquisitionDefaults,mcsEjectionTimes);
   if(acquisitionRole)roles.add(acquisitionRole);
   const halfWidth=widthNs===undefined?(row.range[1]-row.range[0])/2:widthNs/2000;
   const range=[tof-halfWidth,tof+halfWidth];
   if(!range.every(Number.isFinite)||range[0]>=range[1])throw Error('Invalid predicted bounds for '+row.name);
   moves.push({row,range});
  }
  // Validate every calibration before committing any change. Re-sample
  // the cached histogram so the next interval uses identical bins.
  for(const {row,range} of moves){
   row.range=range;
   row.previous=sample(state.spectrum,range,row.tag);
  }
  return {updated:moves.length,skipped:rows.length-moves.length,...(roles.size?{acquisitionRoles:[...roles]}:{})};
 }
 function edit(input){
  if(!input||typeof input!=='object')throw Error('Invalid rate ROI.');
  const {action,id,range,tag}=input;
  if(action==='clearAll'){
   // Don't remove a region added by another client since confirmation.
   if(!Array.isArray(input.ids)||input.ids.length!==rows.length||rows.some((row,i)=>row.id!==input.ids[i]))
    throw Error('The ROI list changed. Review it and try again.');
   rows.length=0;
   serial=0;
   return;
  }
  const name=typeof input.name==='string'?input.name.trim():'';
  if((action==='add'||action==='rename')&&(!name||name.length>100))throw Error('Enter an ROI name of 1–100 characters.');
  if(action==='add'){
   if(!state?.spectrum||input.sourceId!==sourceId)throw Error('Spectrum changed. Select the ROI again.');
   if(!Array.isArray(range)||range.length!==2||!range.every(Number.isFinite)||range[0]>=range[1])throw Error('Invalid rate ROI bounds.');
   if(rows.length>=64)throw Error('The rate meter already has 64 ROIs.');
   add(range,name,tag);
   return;
  }
  const row=rows.find(r=>r.id===id);
  if(!row)throw Error('Rate ROI no longer exists.');
  if(action==='remove')rows.splice(rows.indexOf(row),1);
  else if(action==='rename'){checkName(name,row.tag,row);row.name=name;}
  else if(action==='tag'&&[0,1].includes(tag)){
   if(tag!==row.tag)switchTag(row);
  }else throw Error('Invalid rate ROI action.');
 }
 function snapshot(history=false){
  return rows.map(({id,name,tag,color,range,x,y,rateSigma})=>({id,name,tag,color,range:[...range],...(history?{x:[...x],y:[...y],rateSigma:[...rateSigma]}:{})}));
 }
 return {rows,update,selectChannel,resetBaselines,add,switchTag,edit,recenter,snapshot,get sourceId(){return sourceId;}};
}
