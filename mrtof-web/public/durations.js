// Timing inputs use microseconds. One FPGA clock tick is 0.005 µs.
export function roundTimingInput(name,value){
 if(name==='FTrfclk'||!Number.isFinite(value)||Math.abs(value)>=Number.MAX_SAFE_INTEGER/200)return value;
 const ticks=Math.round(Math.abs(value)*200);
 return ticks===0 ? 0 : Math.sign(value)*ticks/200;
}

// Flat-trap ejection to MRTOF opening, in TAG order. Subtract integer
// edges before converting to µs, including an opening across the cycle end.
export function fpgaEjectionTimes(ticks){
 const period=ticks[0];
 return [[28,34],[38,44]].map(([start,end])=>
  ((ticks[end]-ticks[start]+period)%period)/200);
}

// Inverse of identifiable relationships in the basic Python register profile.
// These are quantized effective durations, not a recovery of original input precision.
export function durationsFromTicks(ticks){
 const recovered={};
 if(!Array.isArray(ticks)||ticks.length!==64||ticks.some(v=>!Number.isInteger(v)||v<0||v>0xffffffff)||ticks[0]<=0)return recovered;
 const t=ticks.map(v=>v/200),period=t[0],epsilon=0.011;
 const put=(name,value,positive=false)=>{if(Number.isFinite(value)&&(!positive||value>=0)&&Math.abs(value)<=period)recovered[name]=Math.round(value*1000)/1000;};
 const diff=(name,a,b,positive=false)=>put(name,t[a]-t[b],positive);
 const common=(name,a,b,c,d,positive=false)=>{if(Math.abs((t[a]-t[b])-(t[c]-t[d]))<=epsilon)diff(name,a,b,positive);};
 put('M_Period',period,true);
 // Use the phase widths shown in the chart, including the gap to the next cycle.
 const cycle=ticks[0];
 for(const [prefix,indices] of [['fQT',[2,3,6,7]],['rQT',[14,15,18,19]]]){
  const edges=indices.map(index=>ticks[index]);
  if(edges.some(edge=>edge>=cycle))continue;
  const widths=edges.map((edge,i)=>(edges[(i+1)%edges.length]-edge+cycle)%cycle);
  if(widths.reduce((sum,width)=>sum+width,0)===cycle){
   ['acc','cool','eje','thru'].forEach((phase,i)=>put(prefix+phase,widths[i]/200,true));
  }
 }
 diff('FTacc1',9,8,true);diff('FTacc2',21,20,true);
 for(const [name,thru,nextAcc] of [['FTthru1',11,20],['FTthru2',23,8]]){
  if(ticks[thru]<cycle&&ticks[nextAcc]<cycle){
   put(name,(ticks[nextAcc]-ticks[thru]+cycle)%cycle/200,true);
  }
 }
 // Through begins at the end of Cool.
 const leads=[];
 for(const [name,cool,eject,thru] of [['FTcool1',9,28,11],['FTcool2',21,38,23]]){
  if(ticks[cool]>=cycle||ticks[thru]>=cycle)continue;
  put(name,(ticks[thru]-ticks[cool]+cycle)%cycle/200,true);
  if(ticks[eject]>=cycle)continue;
  const lead=t[thru]-t[eject];
  leads.push(lead-Math.round(lead/period)*period);
 }
 if(leads.length===2&&Math.abs(leads[0]-leads[1])<=epsilon){
  put('FTejeLead',(leads[0]+leads[1])/2);
 }
 common('QTc2FTa',6,8,18,20);
 common('FTejeW',29,28,39,38,true);
 common('shuntingDelay',28,31,38,41);
 diff('FT1eje2FT2eje',38,28);
 diff('FT1eje2DT',26,28);diff('FT1DTW',27,26,true);
 diff('FT2eje2DT2',36,38);diff('FT2DTW',37,36,true);
 diff('FT1eje2MTinj',32,28);diff('MTinjW',33,32,true);
 diff('FT2eje2MTinj',42,38);diff('MTinjW2',43,42,true);
 diff('FT1eje2MTeje',34,28);diff('FT2eje2MTeje',44,38);
 diff('MTejeW',35,34,true);diff('MTejeW2',45,44,true);
 diff('BNon',48,28);diff('BNwidth',49,48,true);
 // Legacy configurations left both BN2 slots empty.
 const [bn2On,bn2Off]=ticks.slice(50,52);
 if((bn2On!==0||bn2Off!==0)&&bn2On<cycle&&bn2Off<cycle&&ticks[38]<cycle){
  const delay=t[50]-t[38];
  put('BNon2',delay-Math.round(delay/period)*period);
  put('BNwidth2',(bn2Off-bn2On+cycle)%cycle/200,true);
 }
 // Recover the shared margins only when both veto windows contain their FT pulse.
 const vetoMargins=[[28,29,52,53],[38,39,54,55]].map(slots=>{
  const [ftOn,ftOff,vetoOn,vetoOff]=slots.map(slot=>ticks[slot]);
  if([ftOn,ftOff,vetoOn,vetoOff].some(edge=>edge>=cycle)||vetoOn===vetoOff)return null;
  const distance=(on,off)=>(off-on+cycle)%cycle;
  const lead=distance(vetoOn,ftOn);
  const tail=distance(ftOff,vetoOff);
  if(lead+distance(ftOn,ftOff)+tail!==distance(vetoOn,vetoOff))return null;
  return {lead,tail};
 });
 const [firstVeto,secondVeto]=vetoMargins;
 if(firstVeto&&secondVeto&&firstVeto.lead===secondVeto.lead&&firstVeto.tail===secondVeto.tail){
  put('vetoR',firstVeto.lead/200,true);
  put('vetoT',firstVeto.tail/200,true);
 }
 // The basic writer adds toffset to four zero placeholders and to fQT cooling,
 // which starts at 1 µs. Check both signatures before trusting the placeholders.
 const offset=ticks[12];
 const cooling=(offset+200)%cycle;
 if(offset<cycle&&[13,24,25].every(slot=>ticks[slot]===offset)&&
    ticks[3]===ticks[4]&&ticks[3]<cycle&&Math.abs(ticks[3]-cooling)<=1){
  put('toffset',offset/200);
 }
 // Original accumulation settings may be clamped.
 return recovered;
}
