import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,symlink,realpath,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prepareRunPanel,panelPathParts} from '../acquisition-png.js';

const listPath=String.raw`h:\data\261215\runs\1Rb87@10_1.lst`;
const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG1sAAAAASUVORK5CYII=';
const image=Buffer.from(png.split(',')[1],'base64');
async function fixture(t){
 const base=await realpath(await mkdtemp(join(tmpdir(),'mrtof-panel-')));
 t.after(()=>rm(base,{recursive:true,force:true}));
 const settings={dataServerMountPoint:base,dataServerFilesystem:{type:'cifs',target:base,source:'//nas/share'}};
 return {base,settings,path:join(base,'data/261215/runs/1Rb87@10_1.png')};
}
test('maps drive and UNC roots and rejects traversal and symlinks',async t=>{
 const {settings,base}=await fixture(t);
 const parts=['data','261215','runs','1Rb87@10_1.png'];
 assert.deepEqual(panelPathParts(listPath),parts);
 assert.deepEqual(panelPathParts(String.raw`\\nas\share\data\261215\runs\1Rb87@10_1.lst`),parts);
 assert.throws(()=>panelPathParts(String.raw`h:\..\bad.lst`));
 await symlink(tmpdir(),join(base,'data'));
 assert.match((await prepareRunPanel(settings,listPath,png,{verify:realpath})).message,/Unsafe/);
});
test('creates dated runs folders before returning and preserves an existing PNG',async t=>{
 const {settings,path}=await fixture(t);
 const options={verify:realpath};
 const saved=await prepareRunPanel(settings,listPath,png,options);
 assert.equal(saved.warning,false);
 assert.deepEqual(await readFile(path),image);
 const duplicate=await prepareRunPanel(settings,listPath,png,options);
 assert.equal(duplicate.warning,true);
 assert.match(duplicate.message,/EEXIST/);
 const next=await prepareRunPanel(settings,listPath.replace('261215','261216'),png,options);
 assert.equal(next.warning,false);
 assert.deepEqual(await readFile(path.replace('261215','261216')),image);
});
test('disconnected SMB returns a warning without local writes',async t=>{
 const {settings,base}=await fixture(t);
 const result=await prepareRunPanel(settings,listPath,png);
 assert.equal(result.warning,true);
 assert.match(result.message,/NAS is not mounted/);
 assert.deepEqual(await readdir(base),[]);
});
test('creates the run directory even if the panel capture failed',async t=>{
 const {settings,base}=await fixture(t);
 const result=await prepareRunPanel(settings,listPath,null,{verify:realpath});
 assert.equal(result.warning,true);
 assert.deepEqual(await readdir(join(base,'data/261215/runs')),[]);
});
test('slow SMB check returns a warning and cannot initiate a late write',async t=>{
 const {settings,base}=await fixture(t);
 let resume;
 const pending=new Promise(resolve=>{resume=resolve;});
 const result=await prepareRunPanel(settings,listPath,png,{verify:()=>pending,timeoutMs:10});
 assert.equal(result.warning,true);
 assert.match(result.message,/did not respond/);
 resume(base);
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(await readdir(base),[]);
});
