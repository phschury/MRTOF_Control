import {join,win32} from 'node:path';
import {mkdir,lstat,writeFile} from 'node:fs/promises';
import {verifyDataDirectory} from './data-server-storage.js';

export function panelPathParts(listPath){
 const root=win32.parse(listPath).root;
 const parts=listPath.slice(root.length).split('\\');
 if(!root.endsWith('\\')||!win32.isAbsolute(listPath)||listPath.includes('/')||
    parts.some(part=>!part||/[. ]$/.test(part)||part.includes(':'))||!/^.+\.lst$/i.test(parts.at(-1)))
  throw Error('Invalid MCS output path.');
 parts[parts.length-1]=parts.at(-1).replace(/\.lst$/i,'.png');
 return parts;
}

async function smbDirectory(path,mount){
 if(!path)throw Error('Set the Data server mount point in Preferences.');
 if(!['cifs','smb3','smbfs'].includes(mount?.type))
  throw Error('NAS is not mounted as SMB. Connect it and save the mount point in Preferences.');
 try{return (await verifyDataDirectory(path,mount)).directory;}
 catch(error){throw Error('NAS is not mounted or writable. '+error.message);}
}

export async function savePanel({base,mount,listPath,image},verify=smbDirectory){
 let directory=await verify(base,mount);
 const parts=panelPathParts(listPath);
 const name=parts.pop();
 for(const part of parts){
  const child=join(directory,part);
  try{await mkdir(child);}
  catch(error){if(error.code!=='EEXIST')throw error;}
  if(!(await lstat(child)).isDirectory())throw Error('Unsafe output directory: '+child);
  directory=await verify(child,mount);
  if(directory!==child)throw Error('Output directory changed during save.');
 }
 const path=join(directory,name);
 await writeFile(path,image,{flag:'wx'});
 return path;
}

// Keep the snapshot on Node so closing the initiating tab does not lose the run.
export function createPanelRecorder({readStatus,notify,verify=smbDirectory,interval=2000}){
 const jobs=new Map();
 const key=target=>JSON.stringify([target.ip,target.port]);
 const current=job=>jobs.get(key(job.target))===job;
 function prepare(settings,listPath,png){
  const job={base:settings.dataServerMountPoint,mount:settings.dataServerFilesystem,listPath};
  if(typeof png==='string'&&png.startsWith('data:image/png;base64,')){
   const image=Buffer.from(png.slice('data:image/png;base64,'.length),'base64');
   if(image.length>=33&&image.subarray(0,8).toString('hex')==='89504e470d0a1a0a')job.image=image;
  }
  job.check=verify(job.base,job.mount).then(()=>null,error=>error.message);
  return job;
 }
 function finish(target){
  const job=jobs.get(key(target));
  if(!job)return;
  jobs.delete(key(target));
  clearTimeout(job.timer);
  clearTimeout(job.timeout);
  if(!job.image)return;
  notify('');
  void savePanel(job,verify).then(path=>notify('Panel PNG saved to '+path,false,'result'),
   error=>notify('Panel PNG could not be saved for '+job.listPath+'. '+error.message,true,'result'));
 }
 function schedule(job){
  job.timer=setTimeout(async()=>{
   try{
    const status=await readStatus(job.target);
    if(!current(job))return;
    if(status.running===false)return finish(job.target);
   }catch(error){
    if(current(job))notify('Waiting for MCS completion confirmation. '+error.message,true);
   }
   if(current(job))schedule(job);
  },interval);
  job.timer.unref();
 }
 function start(job,target){
  finish(target);
  jobs.set(key(target),job);
  job.target=target;
  notify('Checking NAS for panel PNG…');
  job.timeout=setTimeout(()=>{
   if(current(job))notify('NAS did not respond. The panel PNG may not be saved.',true);
  },3000);
  job.timeout.unref();
  job.check.then(error=>{
   clearTimeout(job.timeout);
   if(!current(job))return;
   if(error)notify('Panel PNG cannot be written. '+error,true);
   else if(!job.image)notify('Panel PNG could not be captured. Acquisition continues.',true);
   else notify('Panel PNG will be saved when acquisition finishes.');
  });
  if(job.image)schedule(job);
 }
 function cancel(){
  for(const job of jobs.values()){
   clearTimeout(job.timer);
   clearTimeout(job.timeout);
  }
  jobs.clear();
 }
 return {prepare,start,finish,cancel};
}
