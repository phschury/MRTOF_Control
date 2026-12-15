import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,symlink,realpath,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createPanelRecorder,panelPathParts,savePanel} from '../acquisition-png.js';

const target={ip:'192.0.2.1',port:6342};
const listPath=String.raw`h:\data\261215\runs\1Rb87@10_1.lst`;
const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG1sAAAAASUVORK5CYII=';
const image=Buffer.from(png.split(',')[1],'base64');
async function fixture(t,options={}){
 const base=await realpath(await mkdtemp(join(tmpdir(),'mrtof-panel-')));
 const messages=[];
 const recorder=createPanelRecorder({notify:(message,warning)=>messages.push({message,warning}),
  verify:realpath,readStatus:async()=>({running:true}),...options});
 t.after(async()=>{recorder.cancel();await rm(base,{recursive:true,force:true});});
 const settings={dataServerMountPoint:base,dataServerFilesystem:{type:'cifs',target:base,source:'//nas/share'}};
 const job=recorder.prepare(settings,listPath,png);
 return {base,settings,messages,recorder,job,path:join(base,'data/261215/runs/1Rb87@10_1.png')};
}
async function until(predicate){
 for(let i=0;i<200;i++){
  if(predicate())return;
  await delay(10);
 }
 assert.fail('Timed out waiting for PNG event');
}

test('maps drive and UNC roots and rejects traversal and symlinks',async t=>{
 const {job,base}=await fixture(t);
 const parts=['data','261215','runs','1Rb87@10_1.png'];
 assert.deepEqual(panelPathParts(listPath),parts);
 assert.deepEqual(panelPathParts(String.raw`\\nas\share\data\261215\runs\1Rb87@10_1.lst`),parts);
 assert.throws(()=>panelPathParts(String.raw`h:\..\bad.lst`));
 await symlink(tmpdir(),join(base,'data'));
 await assert.rejects(savePanel(job,realpath),/Unsafe/);
});
test('only confirmed completion writes the original panel and never overwrites',async t=>{
 let polls=0;
 const {recorder,job,path,messages,settings,base}=await fixture(t,{interval:5,readStatus:async()=>{
  if(++polls===1)throw Error('temporary outage');
  if(polls===2)return {running:true};
  assert.deepEqual(await readdir(base),[]);
  return {running:false};
 }});
 recorder.start(job,target);
 settings.dataServerMountPoint='/changed';
 await until(()=>messages.some(m=>m.message.includes('PNG saved')));
 assert.equal(polls,3);
 assert.deepEqual(await readFile(path),image);
 recorder.finish(target);
 await assert.rejects(savePanel(job,realpath),{code:'EEXIST'});
});
test('disconnected SMB warns without blocking Start or falling back to local storage',async t=>{
 const {recorder,job,base,messages}=await fixture(t,{verify:undefined});
 recorder.start(job,target);
 await until(()=>messages.some(m=>m.warning&&/NAS is not mounted/.test(m.message)));
 recorder.finish(target);
 await until(()=>messages.some(m=>m.warning&&/could not be saved/.test(m.message)));
 assert.deepEqual(await readdir(base),[]);
});
test('manual stop rechecks the NAS after a reconnect and handles duplicate confirmations once',async t=>{
 let mounted=false;
 const {recorder,job,messages,path}=await fixture(t,{verify:async path=>{
  if(!mounted)throw Error('NAS offline');
  return realpath(path);
 }});
 recorder.start(job,target);
 await until(()=>messages.some(m=>m.warning));
 mounted=true;
 recorder.finish(target);
 recorder.finish(target);
 await until(()=>messages.some(m=>m.message.includes('PNG saved')));
 assert.deepEqual(await readFile(path),image);
 assert.equal(messages.filter(m=>m.message.includes('PNG saved')).length,1);
});
test('disconnect after start prevents directory creation',async t=>{
 let mounted=true;
 const {recorder,job,messages,base}=await fixture(t,{verify:async path=>{
  if(!mounted)throw Error('NAS offline');
  return realpath(path);
 }});
 recorder.start(job,target);
 await until(()=>messages.some(m=>m.message.includes('will be saved')));
 mounted=false;
 recorder.finish(target);
 await until(()=>messages.some(m=>m.warning&&/offline/.test(m.message)));
 assert.deepEqual(await readdir(base),[]);
});
