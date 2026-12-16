import {open} from 'node:fs/promises';
import {join,relative,isAbsolute,sep} from 'node:path';
import {ensureDataSubdirectory,verifyDataDirectory} from './data-server-storage.js';
import {prepareMcsFit,fitMcsResidual} from './mcs-fit.js';

const measurements=['temperature_C','counts','rate_Hz','center_us','amplitude','sigma_ns','leftTail_ns','rightTail_ns',
 'FWHM_ns','FWTM_ns','MRP_half','MRP_tenth','skewness_percent'];
const fields=['value','start_UTC','end_UTC','elapsed_s','start_sweep','end_sweep',
 ...measurements.flatMap(name=>[name,name+'_uncertainty'])];
const clean=value=>String(value??'NAN').replace(/[\r\n\t]/g,' ');
const inside=(root,path)=>{
 const part=relative(root,path);
 return !isAbsolute(part)&&part!=='..'&&!part.startsWith('..'+sep);
};

export async function openScanFile(input,settings,plan,meta,signal) {
 const {folder,filename}=input;
 if(typeof folder!=='string'||!isAbsolute(folder)||typeof filename!=='string'||!filename.trim()||
    /[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(filename))throw Error('Enter an absolute output folder and a valid filename.');
 const base=settings.dataServerMountPoint;
 const mount=settings.dataServerFilesystem;
 const mapped=base&&process.platform!=='win32'&&input.defaultFolder&&!inside(base,folder);
 const requested=mapped?join(base,folder):folder;
 const managed=base&&(mapped||inside(base,requested));
 if(managed&&process.platform!=='win32'&&!mount)throw Error('Save the data server mount in Preferences first.');
 let directory;
 if(managed){
  if(!inside(base,requested))throw Error('Scan directory is outside the configured mount.');
  const parts=relative(base,requested).split(sep).filter(Boolean);
  directory=await ensureDataSubdirectory(base,parts,mount,signal,
   async path=>(await verifyDataDirectory(path,mount)).directory);
 }else{
  ({directory}=await verifyDataDirectory(requested));
 }
 const path=join(directory,filename);
 signal.throwIfAborted();
 const file=await open(path,'wx').catch(error=>{
  if(error.code==='EEXIST')throw Error('Scan file already exists: '+path);
  throw Error('Cannot create scan file: '+error.message);
 });
 async function write(text){
  await file.writeFile(text+'\r\n');
  await file.sync();
 }
 try{
  // Future RF readback: add measured trap amplitudes separately from AFG settings.
  const header=['MCS filename\t'+clean(meta.filename)];
  for(const trap of ['analyte','flat','reference']){
   const rf=meta.rf[trap];
   header.push([trap+' AFG','frequency_Hz',rf?.frequencyHz,'amplitude',rf?.amplitude,
    rf?.amplitudeUnit,'phase_deg',rf?.phaseDeg,'burst',rf?.burst,'output',rf?.outputActive,rf?.error??''].map(clean).join('\t'));
  }
  header.push([meta.mode,plan.label,plan.unit,'TAG'+meta.channel,'ROI_us',...meta.roi].map(clean).join('\t'));
  await write(header.join('\r\n')+'\r\n\r\n'+fields.join('\t')+'\tcenter_source');
 }catch(error){await file.close();throw error;}
 return {path,close:()=>file.close(),append:row=>write(fields.map(key=>clean(row[key])).join('\t')+'\t'+row.source)};
}

export async function analyzeScanPoint(value,start,end,before,after,temp,fitter){
 const elapsed=(end.runtimeMs-start.runtimeMs)/1000;
 if(!(elapsed>0)||end.sweeps<start.sweeps)throw Error('MCS time did not advance or sweep counter reset.');
 if(before.firstBinTimeNs!==after.firstBinTimeNs||before.binWidthNs!==after.binWidthNs||
    before.counts.length!==after.counts.length)throw Error('MCS geometry changed during scan.');
 let total=0,sum=0;
 const x=i=>(before.firstBinTimeNs+i*before.binWidthNs)/1000;
 const counts=after.counts.map((n,i)=>{
  const change=n-before.counts[i];
  if(!Number.isSafeInteger(n)||!Number.isSafeInteger(before.counts[i])||change<0)
   throw Error('Invalid or decreasing MCS bin count. Check for an acquisition reset.');
  total+=change;
  sum+=change*x(i);
  return change;
 });
 const row={value,start_UTC:start.time,end_UTC:end.time,elapsed_s:elapsed,start_sweep:start.sweeps,end_sweep:end.sweeps};
 function pair(key,v,s,scale=1){
  row[key]=Number.isFinite(v)?v*scale:null;
  row[key+'_uncertainty']=Number.isFinite(s)?s*scale:null;
 }
 pair('temperature_C',temp?.temperatureC,temp?.temperatureSigmaC);
 pair('counts',total,Math.sqrt(total));
 pair('rate_Hz',total/elapsed,Math.sqrt(total)/elapsed);
 try{
  const request=prepareMcsFit({spectrum:{...before,counts}},{roi:[x(0),x(counts.length-1)]});
  const {result}=await fitMcsResidual(request,null,fitter);
  const {params:p,metrics:m}=result;
  if(!m||!p.amplitude||!p.sigma||!p.leftSwitching||!p.rightSwitching)throw Error('Incomplete fit.');
  for(const [name,key] of [['center_us','center'],['amplitude','amplitude'],['sigma_ns','sigma'],
   ['leftTail_ns','leftSwitching'],['rightTail_ns','rightSwitching'],['FWHM_ns','fwhm']]){
   pair(name,p[key].value,p[key].sigma,name.endsWith('_ns')?1000:1);
  }
  pair('FWTM_ns',m.fwtm,m.fwtmSigma,1000);
  pair('MRP_half',m.mrp,m.mrpSigma);
  pair('MRP_tenth',m.mrpTenth,m.mrpTenthSigma);
  pair('skewness_percent',m.skewness,m.skewnessSigma,100);
  row.source='DEG';
 }catch(error){
  pair('center_us',total?sum/total:null,null);
  row.source=total?'centroid':'empty';
  row.fitError=error.message;
 }
 return row;
}
