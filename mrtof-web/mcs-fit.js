import {Worker} from 'node:worker_threads';
import fitFunctions from './native/fit-models.cjs';

export const fitModels = ['gaussianConstant','exponentialGaussianHybrid','dualExpGaussian'];

// Fit exactly the cached histogram the operator saw; never request hardware.
export function prepareMcsFit(state, input) {
 const {spectrum,channel,target,error} = state;
 if (!spectrum || error) throw Error('No current MCS spectrum is available for fitting.');
 if (input?.readAt !== spectrum.readAt || input.channel !== channel ||
     input.target?.ip !== target?.ip || input.target?.port !== target?.port)
  throw Error('The spectrum has changed. Select Fit ROI again using the current spectrum.');
 const {roi,model='dualExpGaussian'} = input;
 if (!fitModels.includes(model)) throw Error('Unknown fit model.');
 if (!Array.isArray(roi)||roi.length!==2||!roi.every(Number.isFinite)||roi[0]>=roi[1])
  throw Error('Select a valid TOF ROI.');
 const points=[];
 for(let i=0;i<spectrum.counts.length;i++) {
  const x=(spectrum.firstBinTimeNs+i*spectrum.binWidthNs)/1000;
  if(x<roi[0]||x>roi[1]) continue;
  const y=spectrum.counts[i];
  if(!Number.isFinite(y)||y<0)throw Error('ROI contains unread MCS bins. Read the spectrum again or select a complete region.');
  points.push({x,plotX:x,y});
  if(points.length>100000) throw Error('Select an ROI with no more than 100,000 bins.');
 }
 if(points.length<6)throw Error('Select an ROI containing at least six bins.');
 let min=Infinity,peak=0;
 for(let i=0;i<points.length;i++){
  min=Math.min(min,points[i].y);
  if(points[i].y>points[peak].y)peak=i;
 }
 const max=points[peak].y;
 if(max===0)throw Error('ROI contains no events.');
 const height=Math.max(max-min,1), half=min+height/2;
 let left=peak,right=peak;
 while(left>0&&points[left].y>half)left--;
 while(right<points.length-1&&points[right].y>half)right++;
 const binWidth=spectrum.binWidthNs/1000;
 const fwhm=points[left].y<=half&&points[right].y<=half
  ? points[right].x-points[left].x : Math.max((roi[1]-roi[0])/8,binWidth);
 const sigma=Math.max(fwhm/2.3548200450309493,binWidth);
 const guesses={baseline:min,amplitude:model==='gaussianConstant'?height:max,
  center:points[peak].x,sigma,decay:0,leftSwitching:sigma,rightSwitching:sigma};
 return {points,model,initialFitState:{params:Object.fromEntries(Object.entries(guesses).map(([key,value])=>[key,{value}]))}};
}

export function runMcsFit(request) {
 return new Promise((resolve,reject)=>{
  const worker=new Worker(new URL('./native/fit-worker.cjs',import.meta.url),{workerData:request});
  let finished=false;
  const timer=setTimeout(()=>finish(Error('Fit exceeded the 15-second time limit.')),15000);
  function finish(error,result) {
   if(finished)return;
   finished=true;
   clearTimeout(timer);
   void worker.terminate();
   if(error)reject(error);else resolve(result);
  }
  worker.once('message',result=>result.ok?finish(null,result.fit):finish(Error(result.error)));
  worker.once('error',error=>finish(error));
  worker.once('exit',code=>finish(Error('Fit worker exited ('+code+').')));
 });
}

const degKeys=['center','sigma','amplitude','leftSwitching','rightSwitching'];

function weightedResidualScore(points,params){
 let sum=0;
 for(const {x,y} of points){
  const predicted=fitFunctions.evaluate('dualExpGaussian',x,params);
  const residual=y-predicted;
  sum+=residual*residual/Math.max(y,1);
 }
 return sum;
}

// MPFIT status 1–4 says the optimizer stopped, not that a peak was found.
// Check the physical result and, for actual optimizer results, independently
// recompute the residual objective rather than relying on termination status.
function assessResidualFit(result,fresh){
 const center=result?.params?.center,width=result?.params?.fwhm;
 if(!result?.success||result.model!=='dualExpGaussian'||!Number.isFinite(center?.value)||
    !Number.isFinite(width?.value)||width.value<=0)throw Error('Invalid or non-converged DEG fit.');
 const params=Object.fromEntries(degKeys.map(key=>[key,result.params[key]?.value]));
 if(degKeys.slice(1).some(key=>params[key]!==undefined&&(!Number.isFinite(params[key])||params[key]<=0)))
  throw Error('Degenerate DEG peak amplitude or shape.');
 if(center.bounds&&(center.value<=center.bounds[0]||center.value>=center.bounds[1]))
  throw Error('DEG center reached an ROI boundary.');
 let score=null;
 if(Number.isFinite(result.chi2)&&degKeys.every(key=>Number.isFinite(params[key]))){
  score=weightedResidualScore(fresh.points,params);
  const guesses=Object.fromEntries(degKeys.map(key=>[key,fresh.initialFitState.params[key].value]));
  const initialScore=weightedResidualScore(fresh.points,guesses);
  const zeroScore=fresh.points.reduce((sum,p)=>sum+p.y*p.y/Math.max(p.y,1),0);
  if(!Number.isFinite(score)||score>=zeroScore-1e-9*Math.max(1,zeroScore))
   throw Error('DEG fit did not improve on a zero-count model.');
  if(Number.isFinite(initialScore)&&score>initialScore+1e-6*Math.max(1,initialScore))
   throw Error('DEG fit is worse than the current histogram’s initial estimate.');
 }
 const missingError=result.uncertaintiesValid===false||!Number.isFinite(center.sigma)||center.sigma<=0;
 const reducedChi2=score!==null&&Number.isFinite(result.dof)&&result.dof>0?score/result.dof:result.reducedChi2;
 const poorQuality=Number.isFinite(reducedChi2)&&reducedChi2>5;
 const reason=missingError?'DEG center uncertainty unavailable.':poorQuality?'Large reduced chi-square.':null;
 return {result,seedEligible:!reason,reason,score};
}

// Preserve the fresh estimates before applying a warm start. Retry the same
// residual histogram at most once; a failed/provisional fit must never seed
// the next interval. The manual ROI fit path is intentionally unchanged.
export async function fitMcsResidual(fresh,initialParams,fitter=runMcsFit,isCurrent=()=>true){
 const run=async request=>{
  if(!isCurrent())throw Error('Residual fit no longer current.');
  return assessResidualFit(await fitter(request),fresh);
 };
 if(!initialParams)return {...await run(fresh),attempts:1,seedSource:'fresh',retryReason:null};
 const warm={...fresh,initialFitState:{...fresh.initialFitState,params:{...fresh.initialFitState.params}}};
 for(const key of degKeys){
  const value=initialParams[key]?.value;
  if(Number.isFinite(value))warm.initialFitState.params[key]={value};
 }
 let retryReason,warmCandidate;
 try{
  warmCandidate=await run(warm);
  retryReason=warmCandidate.reason;
  // A perfectly static center can be legitimate. If the current data's
  // peak estimate moved by at least half a bin, compare a fresh fit rather
  // than blindly accepting an unchanged optimizer center.
  const binWidth=fresh.points[1].x-fresh.points[0].x;
  const initialCenter=warm.initialFitState.params.center.value;
  const currentCenter=fresh.initialFitState.params.center.value;
  if(!retryReason&&Math.abs(warmCandidate.result.params.center.value-initialCenter)<=Math.abs(binWidth)*1e-6&&
     Math.abs(currentCenter-initialCenter)>=Math.abs(binWidth)/2)
   retryReason='Warm-start center unchanged despite a shifted peak estimate.';
  if(!retryReason)return {...warmCandidate,attempts:1,seedSource:'warm',retryReason:null};
 }catch(error){retryReason=error.message;}
 try{
  const freshCandidate=await run(fresh);
  // If the warm fit was independently well determined, use it only when
  // the fresh fit is demonstrably worse on these same data. A suspect
  // covariance or a failed fit is never rescued by this comparison.
  if(warmCandidate?.seedEligible&&Number.isFinite(warmCandidate.score)&&
     Number.isFinite(freshCandidate.score)&&(!freshCandidate.seedEligible||freshCandidate.score>warmCandidate.score+1e-6*Math.max(1,warmCandidate.score)))
   return {...warmCandidate,attempts:2,seedSource:'warm',retryReason};
  return {...freshCandidate,attempts:2,seedSource:'fresh',retryReason};
 }catch(error){
  // A sound warm fit that merely triggered the stagnation check remains
  // usable when a fresh retry fails; actual unreliable warm fits do not.
  if(warmCandidate?.seedEligible)return {...warmCandidate,seedEligible:false,
   reason:'Stagnation check could not be resolved by a fresh fit.',attempts:2,seedSource:'warm',
   retryReason:retryReason+' Fresh retry failed: '+error.message};
  throw Error('Warm-start fit: '+retryReason+' Fresh-estimate retry: '+error.message);
 }
}
