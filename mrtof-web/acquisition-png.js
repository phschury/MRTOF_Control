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

async function savePanel({base,mount,listPath,image,signal},verify=smbDirectory){
 let directory=await verify(base,mount);
 const parts=panelPathParts(listPath);
 const name=parts.pop();
 for(const part of parts){
  signal?.throwIfAborted();
  const child=join(directory,part);
  try{await mkdir(child);}
  catch(error){if(error.code!=='EEXIST')throw error;}
  if(!(await lstat(child)).isDirectory())throw Error('Unsafe output directory: '+child);
  directory=await verify(child,mount);
  if(directory!==child)throw Error('Output directory changed during save.');
 }
 signal?.throwIfAborted();
 if(!image)throw Error('The browser could not capture the panel.');
 const path=join(directory,name);
 await writeFile(path,image,{flag:'wx'});
 return path;
}

// Prepare the folder even if browser capture failed. A stalled share must not
// indefinitely delay MCS configuration, and late checks must not initiate a write.
export async function prepareRunPanel(settings,listPath,png,{verify=smbDirectory,timeoutMs=5000}={}){
 const prefix='data:image/png;base64,';
 const bytes=typeof png==='string'&&png.startsWith(prefix)?Buffer.from(png.slice(prefix.length),'base64'):null;
 const image=bytes?.length>=33&&bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a'?bytes:null;
 const controller=new AbortController();
 let timer;
 try{
  const timeout=new Promise((_,reject)=>{
   timer=setTimeout(()=>{
    controller.abort();
    reject(Error('NAS did not respond in time. PNG save is unconfirmed.'));
   },timeoutMs);
  });
  const path=await Promise.race([timeout,savePanel({
   base:settings.dataServerMountPoint,mount:settings.dataServerFilesystem,
   listPath,image,signal:controller.signal
  },verify)]);
  return {message:'Panel PNG saved to '+path,warning:false};
 }catch(error){
  return {message:'Continuing without a confirmed panel PNG for '+listPath+'. '+error.message,warning:true};
 }finally{
  clearTimeout(timer);
 }
}
