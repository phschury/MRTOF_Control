import {basicTimingSlots,vetoTimingSlots,previewBN2Veto} from './public/calculator.js';
import {splitRegisterWords} from './protocol.js';

const edgeSlots=Object.freeze([
 ...basicTimingSlots.slice(2),
 ...vetoTimingSlots,
]);
const slots=Object.freeze(['Period','p',...edgeSlots,'extra[0]','extra[1]','extra[2]','extra[3]']);

function toU32(value) {
 const lower=Math.floor(value);
 // LabVIEW's DBL-to-U32 conversion rounds halfway values to even.
 const rounded=value-lower===0.5 ? lower+(lower%2!==0 ? 1 : 0) : Math.round(value);
 return Math.min(0xffffffff,Math.max(0,rounded));
}

function rfEjectionTiming(start,end,offset,clockMHz,rfMHz) {
 // Both BN2-veto callers select mode 0 (U32 conversion) in round-clk.vi.
 const startTicks=toU32((start+offset)*clockMHz);
 const endTicks=toU32((end+offset)*clockMHz);
 const deltaTicks=endTicks-startTicks;
 return {
  startTicks,endTicks,deltaTicks,
  unroundedDeltaTicks:(end+offset)*clockMHz-(start+offset)*clockMHz,
  rfCycles:deltaTicks/clockMHz*rfMHz,
 };
}

export function previewBN2VetoRegisters(parameters,clockMHz) {
 const preview=previewBN2Veto(parameters,clockMHz);
 const {timings}=preview;
 const clock=preview.clockMHz;
 const period=timings.Period;
 const offset=parameters.toffset;
 const oneShotTimes=edgeSlots.map(name=>{
  const time=name==='Not_Used' ? 0 : timings[name];
  const shifted=time+offset;
  // chkrange-seq-lap.vi applies at most one period correction.
  const upperWrapped=shifted>=period ? shifted-period : shifted;
  return upperWrapped<0 ? upperWrapped+period : upperWrapped;
 });
 // The four extra entries are appended after the offset and range check.
 const times=[period,timings.p,...oneShotTimes,...parameters.extra.slice(0,4)];
 const scaled=times.map(time=>time*clock);
 if(scaled.some(value=>!Number.isFinite(value))){
  throw Error('BN2-veto preview exceeds the numeric range');
 }
 const ticks=scaled.map(toU32);
 // The FPGA writer replaces slot 0 with the final counter value.
 ticks[0]=Math.max(0,ticks[0]-1);

 return {
  ...preview,
  diagnostics:{
   ...preview.diagnostics,
   rfEjection:[
    rfEjectionTiming(timings.FT_rf_on_1,timings.FT_eje_on_1,offset,clock,parameters.FTrfclk),
    rfEjectionTiming(timings.FT_rf_on_2,timings.FT_eje_on_2,offset,clock,parameters.FTrfclk),
   ],
  },
  fpgaPreview:{
   slots,ticks,
   words:splitRegisterWords(ticks),
  },
 };
}
