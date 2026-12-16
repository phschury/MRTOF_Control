import {analysisTag,createRoiRates} from './roi-rates.js';
import {prepareMcsFit,runMcsFit,fitMcsResidual} from './mcs-fit.js';

export const MCS_REFRESH_MS = 30000;

// Keep a copy of the displayed bins so that the next cumulative read can
// be subtracted bin-by-bin. Nulls mark unread data, not zero events.
export function histogramSample(spectrum, range = null) {
 let total = 0, weighted = 0, valid = 0, firstIndex = null, gapStart = null;
 const gaps = [], bins = [];
 const [low, high] = range ?? [-Infinity, Infinity];
 for (let i = 0; i < spectrum.counts.length; i++) {
  const tof = (spectrum.firstBinTimeNs + i * spectrum.binWidthNs) / 1000;
  if (tof < low || tof > high) continue;
  if (firstIndex === null) firstIndex = i;
  const count = spectrum.counts[i];
  if (Number.isFinite(count) && count >= 0) {
   if (gapStart !== null) { gaps.push([gapStart, i]); gapStart = null; }
   bins.push(count);
   total += count;
   weighted += (i - firstIndex) * count;
   valid++;
  } else {
   bins.push(null);
   if (gapStart === null) gapStart = i;
  }
 }
 if (gapStart !== null) gaps.push([gapStart, firstIndex + bins.length]);
 const centroidBin = total > 0 ? firstIndex + weighted / total : null;
 return {total, valid, bins, firstIndex, centroidBin, binWidthNs: spectrum.binWidthNs,
  firstBinTimeNs: spectrum.firstBinTimeNs,
  coverage: JSON.stringify([firstIndex,bins.length,gaps]), time: Date.parse(spectrum.readAt)};
}

// The residual is H_n - H_(n-1), i.e. the counts accumulated in the
// interval. Reject negative residuals instead of clipping or inventing counts.
function residualSample(current, previous) {
 let total=0, weighted=0;
 // The centroid can use equal missing-bin coverage, but a peak fit cannot.
 const counts=current.valid===current.bins.length&&current.bins.length>=6&&current.bins.length<=100000?[]:null;
 for (let i=0;i<current.bins.length;i++) {
  if (current.bins[i] === null) continue;
  const count=current.bins[i]-previous.bins[i];
  if (count < 0) return null;
  total += count;
  weighted += i * count;
  counts?.push(count);
 }
 return total>0 ? {centroidBin:current.firstIndex+weighted/total,counts} : null;
}

export function createMcsRateHistory() {
 let baseline = null, reference = null, fitReference = null, startTime = null, points = [], message = 'Waiting for two spectrum reads…';
 function reset() {
  baseline = null; reference = null; fitReference = null; startTime = null; points = [];
  message = 'Waiting for two spectrum reads…';
 }
 // A new run needs a new centroid and count baseline, but the preceding
 // rates remain useful. Keep the original elapsed-time origin.
 function clearDrift() {
  baseline = null; reference = null; fitReference = null;
  points = points.map(({fit,fitError,...point})=>({...point,driftNs:null}));
  message = 'New acquisition · Waiting for a new reference…';
 }
 function expandWindow(spectrum, range) {
  // Subtract the same bins on both sides of the next interval, keeping
  // the original absolute centroid and fitted center as drift references.
  if (!baseline || !spectrum) return;
  const wider = histogramSample(spectrum, range);
  if (reference && reference.coverage === baseline.coverage) reference.coverage = wider.coverage;
  baseline = wider;
 }
 function add(spectrum, range = null, temperature) {
  const current = histogramSample(spectrum, range);
  if (!Number.isFinite(current.time)) return;
  if (baseline && current.time <= baseline.time) return;
  if (startTime === null) startTime = current.time;
  const elapsed = (current.time - startTime) / 60000;
  const totalText = current.total.toLocaleString() + ' events';
  let rate = null, driftNs = null, residual = null;
  if (!current.valid) {
   baseline = null;
   message = 'No valid bins in the monitoring range.';
  } else {
   // The first nonempty cumulative spectrum defines the fixed reference.
   const newReference = reference === null && current.centroidBin !== null;
   if (newReference) {
    reference = {centroidBin:current.centroidBin, coverage:current.coverage,
     firstBinTimeNs:current.firstBinTimeNs, binWidthNs:current.binWidthNs};
    driftNs = 0;
   }
   if (baseline && (current.valid !== baseline.valid || current.coverage !== baseline.coverage)) {
    message = totalText + ' · Valid bins changed; waiting for the next comparable read.';
   } else if (baseline && current.total < baseline.total) {
    message = totalText + ' · Counter reset; waiting for the next read.';
   } else if (baseline) {
    rate = (current.total - baseline.total) / ((current.time - baseline.time) / 1000);
    message = totalText + ' · ' + rate.toFixed(2) + ' events/s';
    residual = residualSample(current,baseline);
    if (!newReference && reference && current.coverage === reference.coverage && residual) {
     // Subtract in bin coordinates to retain precision on a large absolute TOF.
     driftNs = (residual.centroidBin-reference.centroidBin)*current.binWidthNs;
    }
   } else {
    message = totalText + ' · Waiting for the next read…';
   }
   baseline = current;
  }
  if (Number.isFinite(driftNs)) message += ' · Δt ' + driftNs.toFixed(3) + ' ns';
  else if (reference) message += ' · Δt unavailable for this read';
  const previousFit=points.at(-1)?.fit;
  const initialParams=previousFit?.seedEligible?previousFit.params:null;
  const point={sampleTimeUtc:new Date(current.time).toISOString(),elapsed,rate,driftNs};
  if(temperature!==undefined){
   point.temperatureC=temperature?.temperatureC??null;
   point.temperatureSigmaC=temperature?.temperatureSigmaC??null;
  }
  points.push(point);
  if (points.length>10000)points.shift();
  // The first read is only a baseline; fit the actual residual thereafter.
  if(residual?.counts) {
   const firstBinTimeNs=current.firstBinTimeNs+current.firstIndex*current.binWidthNs;
   return {point,initialParams,spectrum:{counts:residual.counts,firstBinTimeNs,binWidthNs:current.binWidthNs,
    channel:spectrum.channel,readAt:spectrum.readAt}};
  }
 }
 // A relative drift error needs both independent center errors. A
 // converged fit without a covariance can serve only as a provisional zero.
 function updateFitDrift(point) {
  const fit=point.fit;
  const isReference=point===fitReference.point;
  fit.driftNs=(fit.centerUs-fitReference.centerUs)*1000;
  fit.referenceCenterSigmaNs=fitReference.sigmaNs;
  fit.driftSigmaNs=isReference?0:fit.centerSigmaNs!==null&&fitReference.sigmaNs!==null
   ?Math.hypot(fit.centerSigmaNs,fitReference.sigmaNs):null;
  fit.driftUncertaintyReason=fitReference.sigmaNs===null
   ?'Provisional reference: reference center uncertainty unavailable.'
   :isReference?'Reference point: zero drift by definition.'
   :fit.centerSigmaNs===null?'Current fit center uncertainty unavailable.':null;
 }
 function recordFit(point,result,diagnostics) {
  // A reset, acquisition change or history eviction invalidates this job.
  if(!points.includes(point))return;
  if(!result?.success||result.model!=='dualExpGaussian')throw Error('DEG fit did not converge.');
  const center=result.params?.center, width=result.params?.fwhm;
  if(!Number.isFinite(center?.value)||!Number.isFinite(width?.value)||width.value<=0)throw Error('Invalid fitted center or width.');
  const uncertainty=(value,factor=1)=>Number.isFinite(value)&&value>=0?value*factor:null;
  const centerSigmaNs=uncertainty(center.sigma,1000);
  const rebased=fitReference!==null&&fitReference.sigmaNs===null&&centerSigmaNs!==null;
  if(fitReference===null||rebased)fitReference={centerUs:center.value,sigmaNs:centerSigmaNs,point};
  const params=Object.fromEntries(['center','sigma','amplitude','leftSwitching','rightSwitching']
   .filter(key=>Number.isFinite(result.params[key]?.value))
   .map(key=>[key,{value:result.params[key].value,sigma:uncertainty(result.params[key].sigma)}]));
  point.fit={params,centerUs:center.value,centerSigmaNs,
   seedEligible:diagnostics?.seedEligible??false,attempts:diagnostics?.attempts??1,
   seedSource:diagnostics?.seedSource??'fresh',retryReason:diagnostics?.retryReason??null,
   seedReason:diagnostics?.reason??null,
   fwhmNs:width.value*1000,fwhmSigmaNs:uncertainty(width.sigma,1000),
   mrp:Number.isFinite(result.metrics?.mrp)?result.metrics.mrp:center.value>0?center.value/(2*width.value):null,
   mrpSigma:uncertainty(result.metrics?.mrpSigma),
   skewness:Number.isFinite(result.metrics?.skewness)?result.metrics.skewness:null,
   skewnessSigma:uncertainty(result.metrics?.skewnessSigma),
   warning:result.warning??null};
  if(rebased) {
   // Recalculate all retained fit drifts against the definitive reference;
   // do not discard rates, centroid measurements, or shape metrics.
   for(const previous of points)if(previous.fit)updateFitDrift(previous);
  } else updateFitDrift(point);
  return rebased;
 }
 function recordFitError(point,error) {
  if(points.includes(point))point.fitError=String(error?.message??error);
 }
 return {reset, clearDrift, expandWindow, add, recordFit, recordFitError, get points(){return points;}, get message(){return message;},
  get referenceFitCenterUs(){return fitReference?.centerUs??null;},
  get referenceFitCenterSigmaNs(){return fitReference?.sigmaNs??null;},
  get referenceCentroidNs(){return reference ? reference.firstBinTimeNs + reference.centroidBin*reference.binWidthNs : null;}};
}

// Own the MCS polling and rate history in the Node process, not a browser.
export function createMcsMonitor({live, getTarget, reader, readTemperature, fitter=runMcsFit, schedule = setInterval, unschedule = clearInterval}) {
 const history = createMcsRateHistory();
 let rates=createRoiRates();
 let autoTag = true, channel = 0, range = null, roi = null, target = null, targetKey, geometry, spectrum, error = null, lastRuntimeMs = null;
 let reading = false, pending = false, active = false, stopped = false, timer, revision = 0, driftRevision = 0, version = 0, sourceEpoch = 0;
 let previousReadMs = null;
 let acquisition = null;
 const reset = () => { history.reset(); previousReadMs=null; revision++; driftRevision++; version++; };
 const resetDrift = () => { history.clearDrift(); previousReadMs=null; driftRevision++; version++; };
 function promoteChannel(){
    const {channel:oldChannel,counts,failedSegments,receivedBins,overlay,...shared} = spectrum;
    spectrum = {...shared,...overlay,overlay:{channel:oldChannel,counts,failedSegments,receivedBins}};
 }
 function syncTarget() {
  let next = null, targetError = null;
  if (live) {
   try { next = getTarget(); } catch (e) { targetError = e.message; }
  }
  const key = JSON.stringify([next, targetError]);
  if (key !== targetKey) {
   autoTag=true;
   rates=createRoiRates();
   target = next; targetKey = key; sourceEpoch++;
   spectrum = undefined; geometry = undefined; range = null; roi = null; lastRuntimeMs = null;
   acquisition = null; error = targetError; reset();
   if (reading && target) pending = true;
  }
 }
 function snapshot() {
  syncTarget();
  return {mode: !live ? 'simulation' : target ? 'live' : 'unconfigured',
   autoTag, channel, range, roi, target, spectrum: spectrum ?? null, acquisition, reading, error,
   rateRois:rates.snapshot(),rateRoiSource:rates.sourceId,
   version, rate: {revision, driftRevision, points: history.points.map(point=>({...point,...(point.fit?{fit:{...point.fit,params:Object.fromEntries(Object.entries(point.fit.params).map(([key,p])=>[key,{...p}]))}}:{})})), message: history.message, referenceCentroidNs:history.referenceCentroidNs,referenceFitCenterUs:history.referenceFitCenterUs,referenceFitCenterSigmaNs:history.referenceFitCenterSigmaNs}};
 }
 // Compare against the latest valid hardware runtime even when a status
 // read is temporarily unavailable. A run restart clears drift and the
 // count baseline but preserves the historical event rates.
 function observeRuntime(sample) {
  const values = [sample.runtimeAtStartMs,sample.runtimeMs].filter(value=>Number.isFinite(value)&&value>=0);
  const restarted = sample.runtimeResetDuringRead === true ||
   (lastRuntimeMs !== null && values.some(value=>value<lastRuntimeMs)) ||
   (values.length===2 && values[1]<values[0]);
  if (values.length) lastRuntimeMs=values.at(-1);
  if (restarted) {
   spectrum=undefined;
   rates.resetBaselines();
   resetDrift();
  }
  return restarted;
 }
 async function poll() {
  syncTarget();
  if (!live || !target || reading || stopped) return;
  const epoch = sourceEpoch, selected = channel, endpoint = target;
  reading = true; version++;
  try {
   const next = await reader(endpoint, selected);
   syncTarget();
   if (epoch !== sourceEpoch) return;
   observeRuntime(next);
   const key = JSON.stringify([next.firstBinTimeNs, next.binWidthNs, next.numberOfBins, next.limit]);
   if (geometry !== key) {
    if (geometry !== undefined) { range = null; roi = null; reset(); }
    geometry = key;
   }
   const readMs=Date.parse(next.readAt), readRevision=revision;
   let temperature=readTemperature?null:undefined;
   if(readTemperature&&previousReadMs!==null&&readMs>previousReadMs){
    try { temperature=await readTemperature(previousReadMs,readMs); }
    catch { temperature=null; }
    syncTarget();
    if (epoch !== sourceEpoch) return;
    if (revision!==readRevision) temperature=null;
   }
   spectrum = next;
   if(autoTag){
    channel=analysisTag(spectrum,roi??range,channel);
    if(channel!==selected){
     promoteChannel();
     reset();
     temperature=null;
    }
   }
   if(Number.isFinite(readMs))previousReadMs=readMs;
   rates.update({target,spectrum,channel},geometry);
   acquisition = next.acquisition ?? null;
   const job=history.add(spectrum, roi ?? range, temperature);
   error = null;
   if(job){
    // Publish the data and centroid before the worker finishes. Keep hardware
    // polling serialized while the fit is running, but never block Node.
    version++;
    try {
     const sample=job.spectrum;
     const roi=[sample.firstBinTimeNs/1000,(sample.firstBinTimeNs+(sample.counts.length-1)*sample.binWidthNs)/1000];
     const request=prepareMcsFit({spectrum:sample,channel:sample.channel,target:endpoint},
      {readAt:sample.readAt,channel:sample.channel,target:endpoint,roi,model:'dualExpGaussian'});
     const outcome=await fitMcsResidual(request,job.initialParams,fitter,
      ()=>epoch===sourceEpoch&&history.points.includes(job.point));
     if(epoch===sourceEpoch&&history.recordFit(job.point,outcome.result,outcome))driftRevision++;
    } catch(fitError) {
     if(epoch===sourceEpoch)history.recordFitError(job.point,fitError);
    }
   }
  } catch (e) {
   if (epoch === sourceEpoch) {
    observeRuntime(e);
    acquisition = e.acquisition ?? null;
    error = 'MCS read failed ('+endpoint.ip+':'+endpoint.port+'): '+e.message;
   }
  } finally {
   reading = false; version++;
   if (pending) { pending = false; if (!stopped) void poll(); }
  }
 }
 function select(input,calibration) {
  syncTarget();
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Invalid MCS selection.');
  if(Object.hasOwn(input,'rateRoi')){
   if(input.rateRoi?.action==='recenter'){
    if(!spectrum||error)throw Error('Wait for a fresh spectrum.');
    const rateRoiUpdate=rates.recenter(input.rateRoi.sourceId,calibration,input.rateRoi.widthNs);
    version++;
    return {...snapshot(),rateRoiUpdate};
   }
   if(input.rateRoi?.action==='add'&&(!spectrum||error))throw Error('Wait for a fresh spectrum.');
   rates.edit(input.rateRoi);
   version++;
   return snapshot();
  }
  if (Object.hasOwn(input,'channel') && ![0,1,'auto'].includes(input.channel)) throw Error('Select Auto, TAG0 or TAG1');
  function parseBounds(field,current) {
   if(!Object.hasOwn(input,field))return current;
   const value=input[field];
   if(value===null)return null;
   if(Array.isArray(value)&&value.length===2&&value.every(Number.isFinite)&&value[0]!==value[1])
    return [...value].sort((a,b)=>a-b);
   throw Error('Invalid MCS TOF '+field+'.');
  }
  const nextRange=parseBounds('range',range),nextRoi=parseBounds('roi',roi);
  const nextAuto=Object.hasOwn(input,'channel')?input.channel==='auto':autoTag;
  const nextChannel=nextAuto
   ? (error?channel:analysisTag(spectrum,nextRoi??nextRange,channel))
   : input.channel??channel;
  const changedTag=nextChannel!==channel;
  const expanding = input.expandFrom !== undefined;
  if (expanding && ((Object.hasOwn(input,'channel') && changedTag) || !roi || !nextRoi || JSON.stringify(input.expandFrom)!==JSON.stringify(roi) ||
      nextRoi[0]>roi[0] || nextRoi[1]<roi[1])) {
   throw Error('Cannot expand this ROI. Check the current selection and try again.');
  }
  if(autoTag!==nextAuto){autoTag=nextAuto;version++;}
  if (changedTag) {
   channel = nextChannel; range = nextRange; roi = nextRoi; sourceEpoch++;
   // Both TAGs share a read timestamp and bin geometry. Promote the cached
   // analysis TAG immediately while the fresh rate baseline is being read.
   if (spectrum?.overlay?.channel === channel) {
    promoteChannel();
    rates.selectChannel(channel);
   } else {
    spectrum = undefined; error = null;
   }
   reset();
  } else {
   const roiChanged=JSON.stringify(nextRoi)!==JSON.stringify(roi);
   const rangeChanged=JSON.stringify(nextRange)!==JSON.stringify(range);
   range=nextRange;roi=nextRoi;
   // The ROI is the monitoring window when set, independent of zoom.
   if(expanding && roiChanged) {
    history.expandWindow(spectrum,roi);
    version++;
   } else if(roiChanged||(!roi&&rangeChanged))reset();
   else if(rangeChanged)version++; // publish the new viewport without clearing history
  }
  if (input.clearHistory === true) reset();
  if (changedTag || input.readNow === true) {
   if (reading && changedTag) pending = true;
   else if (!reading) void poll();
  }
  return snapshot();
 }
 function refreshAfterAcquisitionChange(started=false) {
  if(started){
   // Even a short run or missing runtime status must split rate intervals.
   // Ignore a read already in flight when Start was confirmed.
   sourceEpoch++;
   lastRuntimeMs=null;
   rates.resetBaselines();
   resetDrift();
  }
  if (!active) return;
  if (reading) pending = true;
  else void poll();
 }
 function start() {
  if (active || !live) return;
  active = true; stopped = false;
  void poll();
  timer = schedule(poll, MCS_REFRESH_MS);
  timer?.unref?.();
 }
 function stop() {
  active = false; stopped = true; pending = false; sourceEpoch++;
  unschedule(timer);
  timer = undefined;
 }
 function rateSnapshot(knownVersion){
  syncTarget();
  if(knownVersion===String(version))return {unchanged:true};
  return {version,rows:rates.snapshot(true),error};
 }
 return {snapshot, rateSnapshot, select, poll, start, stop, refreshAfterAcquisitionChange};
}
