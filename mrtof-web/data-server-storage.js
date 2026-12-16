import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access,lstat,mkdir,readdir,readFile,realpath,stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename,dirname,isAbsolute,join,relative,sep} from 'node:path';
import {promisify} from 'node:util';

const networkTypes=new Set(['cifs','smb3','smbfs','nfs','nfs4','sshfs','fuse.sshfs']);
const unescapeMount=value=>value.replace(/\\([0-7]{3})/g,(_,code)=>String.fromCharCode(parseInt(code,8)));

export function parseLinuxMountInfo(text){
 return text.trim().split('\n').flatMap(line=>{
  const [entry,filesystem]=line.split(' - ');
  if(!filesystem)return [];
  const [, , , ,target]=entry.split(' ');
  const [type,source]=filesystem.split(' ');
  return [{target:unescapeMount(target),type,source:unescapeMount(source)}];
 });
}

async function hostMounts(){
 if(process.platform==='linux')return parseLinuxMountInfo(await readFile('/proc/self/mountinfo','utf8'));
 if(process.platform==='darwin'){
  const {stdout}=await promisify(execFile)('/sbin/mount',[],{timeout:2000});
  return stdout.split('\n').flatMap(line=>{
   const match=line.match(/^(.*?) on (.*?) \(([^,)]+)/);
   return match?[{source:match[1],target:match[2],type:match[3]}]:[];
  });
 }
 return [];
}

function contains(root,path){
 const remainder=relative(root,path);
 return remainder!=='..'&&!remainder.startsWith('..'+sep)&&!isAbsolute(remainder);
}

export function coveringMount(mounts,path){
 return mounts.reduce((best,mount)=>contains(mount.target,path)&&
  (!best||mount.target.length>=best.target.length)?mount:best,null);
}

async function getDirectory(value){
 const path=typeof value==='string'?value.trim():'';
 if(!isAbsolute(path))throw Error('Enter an absolute directory on the Node server.');
 try{
  const directory=await realpath(path);
  if(!(await stat(directory)).isDirectory())throw Error('Not a directory');
  return directory;
 }catch{
  throw Error('The Node server cannot find this directory.');
 }
}

export async function verifyDataDirectory(value,expectedMount){
 const directory=await getDirectory(value);
 const mount=coveringMount(await hostMounts(),directory);
 if(expectedMount&&(!mount||mount.target!==expectedMount.target||
     mount.type!==expectedMount.type||mount.source!==expectedMount.source)){
  throw Error('The selected data filesystem is not mounted. Reconnect it before saving files.');
 }
 try{await access(directory,constants.W_OK|constants.X_OK);}
 catch{throw Error('The Node server cannot access this directory for writing.');}
 return {directory,mount};
}

// Never create the mount point itself. Verify each parent before descending.
export async function ensureDataSubdirectory(base,parts,mount,signal,verify){
 if(parts.some(part=>!part||part==='.'||part==='..'||basename(part)!==part))
  throw Error('Invalid output subdirectory.');
 let directory=await verify(base,mount);
 for(const part of parts){
  signal?.throwIfAborted();
  const child=join(directory,part);
  try{await mkdir(child);}
  catch(error){if(error.code!=='EEXIST')throw error;}
  const requested=await lstat(child,{bigint:true});
  if(!requested.isDirectory())throw Error('Unsafe output directory: '+child);
  directory=await verify(child,mount);
  if(directory!==child){
   // macOS SMB realpath can return the stored spelling (data → Data).
   const resolved=await lstat(directory,{bigint:true});
   if(dirname(directory)!==dirname(child)||basename(directory).toLowerCase()!==part.toLowerCase()||
      !resolved.isDirectory()||!requested.ino||requested.dev!==resolved.dev||requested.ino!==resolved.ino)
    throw Error('Output directory changed during save.');
  }
 }
 return directory;
}

export async function browseDataDirectories(value){
 const directory=await getDirectory(value||homedir());
 const entries=await readdir(directory,{withFileTypes:true});
 const mounts=await hostMounts();
 const mount=coveringMount(mounts,directory);
 const folders=entries.filter(entry=>entry.isDirectory()&&!entry.name.startsWith('.'))
  .map(entry=>entry.name).sort((a,b)=>a.localeCompare(b));
 const locations=[{path:homedir(),label:'Node server home'},...mounts
  .filter(item=>networkTypes.has(item.type)||item.type==='autofs'&&item.target==='/mnt/mrtof-data')
  .map(item=>({path:item.target,label:`${item.source} (${item.target})`}))];
 let writable=true;
 try{await access(directory,constants.W_OK|constants.X_OK);}
 catch{writable=false;}
 const parent=dirname(directory);
 return {directory,parent:parent===directory?null:parent,mount,locations,writable,
  folders:folders.slice(0,500).map(name=>({name,path:join(directory,name)})),
  truncated:folders.length>500};
}
