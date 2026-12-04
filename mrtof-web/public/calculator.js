export const basicTimingSlots=Object.freeze(["Period", "p", "fQT_acc", "fQT_cool", "fQT_cool", "fQT_thru", "fQT_eje", "fQT_thru", "FT_acc1", "FT_cool1", "FT_cool1", "FT_thru1", "Not_Used", "Not_Used", "rQT_acc", "rQT_cool", "rQT_cool", "rQT_thru", "rQT_eje", "rQT_thru", "FT_acc2", "FT_cool2", "FT_acc2", "FT_thru2", "Not_Used", "Not_Used", "DT_on_1", "DT_off_1", "FT_eje_on_1", "FT_eje_off_1", "FT_rf_on_1", "FT_rf_off_1", "MT_inj_on_1", "MT_inj_off_1", "MT_eje_on_1", "MT_eje_off_1", "DT_on_2", "DT_off_2", "FT_eje_on_2", "FT_eje_off_2", "FT_rf_on_2", "FT_rf_off_2", "MT_inj_on_2", "MT_inj_off_2", "MT_eje_on_2", "MT_eje_off_2", "TAG_on", "TAG_off", "BN_on", "BN_off", "BN_on_2", "BN_off_2"]);

export const vetoTimingSlots=Object.freeze(['veto_on_1','veto_off_1','veto_on_2','veto_off_2']);

export function calculate(d, detailed=false){
 return calculateTimings(d, detailed);
}

export function previewBN2Veto(parameters, clockMHz=200){
 if(!Number.isFinite(clockMHz)||clockMHz<=0)throw Error('clockMHz must be a positive finite number');
 return calculateTimings(parameters, true, clockMHz);
}

function calculateTimings(d, detailed, clockMHz){
const bn2Veto=clockMHz!==undefined;
const alignRF=bn2Veto||d.alignRF===true;
const timingClockMHz=clockMHz??200;
const quantize=time=>Math.trunc(time*timingClockMHz)/timingClockMHz;
const rfStart=(off,accumulation)=>{
 const cycles=Math.trunc((off-accumulation+d.rf2acc)*d.FTrfclk);
 return off-quantize(cycles*(1/d.FTrfclk));
};
let oPeriod = d.M_Period;
let op      = 0.05;
let ofQT_cool = 1.0;
let ofQT_eje  = ofQT_cool + d.fQTcool;
let ofQT_thru = ofQT_eje  + d.fQTeje;
let ofQT_acc = ofQT_thru+d.fQTthru;
const firstAccumulationFits=bn2Veto
 ? d.M_Period-ofQT_thru-d.fQTthru-d.fQTacc>0
 : d.M_Period-d.fQTacc>ofQT_acc;
if (firstAccumulationFits) {
ofQT_acc = d.M_Period-d.fQTacc;
}
let ABSfQTacc = d.M_Period-ofQT_acc;
let oFT_acc1  = ofQT_eje  - d.QTc2FTa;
let oFT_cool1 = oFT_acc1  + d.FTacc1;
let oFT_thru1 = oFT_cool1 + d.FTcool1;
const firstEjection=oFT_thru1-d.FTejeLead;
let oFT_eje_on_1  = alignRF ? quantize(firstEjection) : firstEjection;
let oFT_eje_off_1 = oFT_eje_on_1 + d.FTejeW;
let oFT_rf_off_1 = oFT_eje_on_1 - (alignRF ? quantize(d.rfoff2eje/d.FTrfclk) : d.rfoff2eje/d.FTrfclk);
let oFT_rf_on_1  = alignRF ? rfStart(oFT_rf_off_1,oFT_acc1) : oFT_acc1-d.rf2acc;
let oDT_on_1  = oFT_eje_on_1 + d.FT1eje2DT;
let oDT_off_1 = oDT_on_1     + d.FT1DTW;
let oMT_inj_on_1  = oFT_eje_on_1 + d.FT1eje2MTinj;
let oMT_inj_off_1 = oMT_inj_on_1 + d.MTinjW;
let oMT_eje_on_1  = oFT_eje_on_1 + d.FT1eje2MTeje;
let oMT_eje_off_1 = oMT_eje_on_1 + d.MTejeW;
const secondEjection=oFT_eje_on_1+d.FT1eje2FT2eje;
let oFT_eje_on_2 = alignRF ? quantize(secondEjection) : secondEjection;
let orQT_cool = (oFT_eje_on_2 + d.FTejeLead)-(d.FTcool2+d.FTacc2-d.QTc2FTa)-d.rQTcool;
let orQT_eje  = orQT_cool     + d.rQTcool;
let orQT_thru = orQT_eje      + d.rQTeje;
let orQT_acc = (orQT_cool-d.rQTacc);
if (d.rQTacc >= orQT_cool) {
const reverseThroughEnd=orQT_thru+d.rQTthru;
const reverseRemaining=bn2Veto
 ? d.M_Period-reverseThroughEnd+orQT_cool
 : d.M_Period-orQT_thru-d.rQTthru+orQT_cool;
if (reverseRemaining < d.rQTacc) {
orQT_acc = reverseThroughEnd;
} else {
orQT_acc = d.M_Period-(d.rQTacc-orQT_cool);
}}
let ABSrQTacc = (orQT_acc < orQT_cool) ? (orQT_cool-orQT_acc) : (d.M_Period-orQT_acc)+orQT_cool;
let oFT_acc2  = orQT_eje  - d.QTc2FTa;
let oFT_cool2 = oFT_acc2  + d.FTacc2;
let oFT_thru2 = oFT_cool2 + d.FTcool2;
let oFT_eje_off_2 = oFT_eje_on_2 + d.FTejeW;
let oFT_rf_off_2 = oFT_eje_on_2 - (alignRF ? quantize(d.rfoff2eje/d.FTrfclk) : d.rfoff2eje/d.FTrfclk);
let oFT_rf_on_2  = alignRF ? rfStart(oFT_rf_off_2,oFT_acc2) : oFT_acc2-d.rf2acc;
if(alignRF&&!bn2Veto&&(oFT_rf_off_1<=oFT_rf_on_1||oFT_rf_off_2<=oFT_rf_on_2)){
 throw Error('RF alignment requires a positive RF burst in both TAGs');
}
let Thalf     = oFT_eje_on_2 - oFT_eje_on_1;
let oDT_on_2  = oFT_eje_on_2 + d.FT2eje2DT2;
let oDT_off_2 = oDT_on_2     + d.FT2DTW;
let oMT_inj_on_2  = oFT_eje_on_2 + d.FT2eje2MTinj;
let oMT_inj_off_2 = oMT_inj_on_2 + d.MTinjW2;
let oMT_eje_on_2  = oFT_eje_on_2 + d.FT2eje2MTeje;
let oMT_eje_off_2 = oMT_eje_on_2 + (d.MTejeW2 ?? d.MTejeW);
let oTAG_on   = oFT_eje_on_2 - 2.0;
let oTAG_off  = oFT_eje_on_1 - 2.0;
let oBN_on    = oFT_eje_on_1 + d.BNon;
let oBN_off   = oBN_on       + d.BNwidth;
let oBN_on_2  = oFT_eje_on_2 + d.BNon2;
let oBN_off_2 = oBN_on_2     + d.BNwidth2;
let x1 = oFT_eje_on_2 - oMT_eje_off_1;
if (x1 < 0) x1 += d.M_Period;
let x2 = oFT_eje_on_1 - oMT_eje_off_2;
if (x2 < 0) x2 += d.M_Period;
let dMTejetoFT = x1 - x2;
const values=[oPeriod,  op,
                                  ofQT_acc, ofQT_cool, ofQT_thru, ofQT_eje,  oFT_acc1, oFT_cool1, oFT_thru1,
                                  orQT_acc, orQT_cool, orQT_eje,  orQT_thru, oFT_acc2, oFT_cool2, oFT_thru2,
                                  oDT_on_1, oDT_off_1,
                                  oFT_eje_on_1, oFT_eje_off_1, oFT_rf_on_1,  oFT_rf_off_1,
                                  oMT_inj_on_1, oMT_inj_off_1, oMT_eje_on_1, oMT_eje_off_1,
                                  oDT_on_2, oDT_off_2,
                                  oFT_eje_on_2, oFT_eje_off_2, oFT_rf_on_2,  oFT_rf_off_2,
                                  oMT_inj_on_2, oMT_inj_off_2, oMT_eje_on_2, oMT_eje_off_2,
                                  oTAG_on,  oTAG_off, oBN_on, oBN_off, oBN_on_2, oBN_off_2,
                                  0,
                                 ];
const names=["Period", "p", "fQT_acc", "fQT_cool", "fQT_thru", "fQT_eje", "FT_acc1", "FT_cool1", "FT_thru1", "rQT_acc", "rQT_cool", "rQT_eje", "rQT_thru", "FT_acc2", "FT_cool2", "FT_thru2", "DT_on_1", "DT_off_1", "FT_eje_on_1", "FT_eje_off_1", "FT_rf_on_1", "FT_rf_off_1", "MT_inj_on_1", "MT_inj_off_1", "MT_eje_on_1", "MT_eje_off_1", "DT_on_2", "DT_off_2", "FT_eje_on_2", "FT_eje_off_2", "FT_rf_on_2", "FT_rf_off_2", "MT_inj_on_2", "MT_inj_off_2", "MT_eje_on_2", "MT_eje_off_2", "TAG_on", "TAG_off", "BN_on", "BN_off", "BN_on_2", "BN_off_2", "Not_Used"];
if(bn2Veto){
 // Its two veto inputs are extra[4] and extra[5].
 const vetoRise=d.extra[4];
 const vetoTail=d.extra[5];
 const timings=Object.fromEntries(names.slice(0,-1).map((name,i)=>[name,values[i]]));
 Object.assign(timings,{
  veto_on_1:oFT_eje_on_1-vetoRise, veto_off_1:oFT_eje_off_1+vetoTail,
  veto_on_2:oFT_eje_on_2-vetoRise, veto_off_2:oFT_eje_off_2+vetoTail,
 });
 const diagnostics={frequencyHz:1e6/d.M_Period, ABSfQTacc, ABSrQTacc, Thalf, x1, x2, dMTejetoFT};
 if(d.M_Period<=0||d.FTrfclk<=0||[...Object.values(timings),...Object.values(diagnostics)].some(value=>!Number.isFinite(value))){
  throw Error('Invalid BN2-veto derived time, period or RF frequency');
 }
 return {profile:'bn2-veto',stageable:false,clockMHz,timings,diagnostics};
}
values.forEach((v,i)=>{if(i>=2)values[i]+=d.toffset;});
if(d.BNwidth2<0||d.BNwidth2>=oPeriod)throw Error('Second BN pulse width must be at least zero and less than the period');
for(const name of ['BN_on_2','BN_off_2']){
 const i=names.indexOf(name);
 const edge=values[i]%oPeriod;
 values[i]=edge<0 ? edge+oPeriod : edge;
}
const map=basicTimingSlots;
const ticks=Array(64).fill(0);
map.forEach((name,i)=>{
 const tick=values[names.indexOf(name)]*200;
 const nearest=Math.round(tick);
 // Preserve integer clock edges through floating-point arithmetic.
 const onClock=Math.abs(tick-nearest)<=4*Number.EPSILON*Math.abs(tick);
 ticks[i]=alignRF&&onClock ? nearest : Math.trunc(tick);
});
if(values.some(v=>!Number.isFinite(v)||v<0||v*200>4294967295)||d.M_Period<=0||d.FTrfclk<=0){
 throw Error('Invalid derived time, period or RF frequency');
}
const timings=Object.fromEntries(names.map((name,i)=>[name,values[i]]));
let mapping=map;
if(Object.hasOwn(d,'vetoR')||Object.hasOwn(d,'vetoT')){
 if(![d.vetoR,d.vetoT].every(value=>Number.isFinite(value)&&value>=0)){
  throw Error('Enter both veto margins as nonnegative numbers, or leave both blank');
 }
 const period=ticks[0];
 const lead=Math.round(d.vetoR*200);
 const tail=Math.round(d.vetoT*200);
 const wrap=edge=>((edge%period)+period)%period;
 const vetoEdges=[];
 for(const [start,end] of [[ticks[28],ticks[29]],[ticks[38],ticks[39]]]){
  const width=end-start+lead+tail;
  if(!(width>0&&width<period))throw Error('Each veto window must span at least one FPGA tick and less than one period');
  vetoEdges.push(wrap(start-lead),wrap(end+tail));
 }
 mapping=[...map,...vetoTimingSlots];
 ticks.splice(map.length,vetoEdges.length,...vetoEdges);
 vetoTimingSlots.forEach((name,i)=>{timings[name]=vetoEdges[i]/200;});
}
return detailed ? {ticks,timings,mapping} : ticks;
}
