import {createMcsMonitor} from '../mcs-monitor.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRoiRates} from '../roi-rates.js';

function state(t,a,b,channel=0,runtimeMs=t*1000){
 const counts=[a,b];
 return {channel,spectrum:{firstBinTimeNs:0,binWidthNs:1000,channel,counts:counts[channel],
  overlay:{channel:1-channel,counts:counts[1-channel]},readAt:new Date(t*1000).toISOString(),runtimeMs}};
}

test('named ROIs select strictly dominant TAGs once and ignore zoom and Analyze changes',()=>{
 const m=createRoiRates();
 m.update(state(1,[1,91,1,0],[91,1,9,0]),'source');
 for(let i=0;i<4;i++)m.add([i,i+.2],'peak '+i);
 assert.deepEqual(m.rows.map(r=>r.tag),[1,0,0,0]);
 m.update({...state(3,[500,101,3,0],[95,2,10,0],1),range:[2,3]},'source');
 assert.deepEqual(m.rows.map(r=>r.y),[[2],[5],[1],[0]]);
 m.switchTag(m.rows[0]);
 m.update(state(5,[506,103,3,0],[95,2,10,0]),'source');
 assert.deepEqual(m.rows[0].y,[3]);
 assert.deepEqual(m.rows[1].y,[5,1]);
 m.update(state(6,[1],[2]),'other');
 assert.deepEqual(m.rows[0].y,[3,null]);
 assert.equal(m.rows.length,4);
});

test('duplicate reads, missing bins, counter decreases and runtime resets',()=>{
 const m=createRoiRates();
 m.update(state(1,[3,1],[0,0]),'a');
 m.add([0,1],'peak');
 for(const [t,a] of [[1,[3,1]],[2,[8,null]],[3,[9,null]],[4,[3,null]],[5,[5,null]]])
  m.update(state(t,a,[0,0]),'a');
 m.update(state(6,[12,null],[0,0],0,100),'a');
 assert.deepEqual(m.rows[0].y,[null,1,null,2,null]);
});

test('a discarded mixed-run spectrum keeps named regions and breaks the baseline',()=>{
 const m=createRoiRates();
 m.update(state(1,[1],[0]),'a');
 m.add([0,1],'peak');
 m.update({spectrum:null,error:'restart'},'missing');
 m.update(state(3,[5],[0]),'a');
 m.update(state(4,[7],[0]),'a');
 assert.deepEqual(m.rows[0].y,[null,2]);
});


test('monitor collects named rates without a browser and returns independent history snapshots',async()=>{
 let t=0,ip='test';
 const m=createMcsMonitor({live:true,getTarget:()=>({ip}),reader:async()=>{
  t++;
  return state(t,[t],[20*t]).spectrum;
 }});
 await m.poll();
 const sourceId=m.snapshot().rateRoiSource;
 await m.poll();
 const add={action:'add',range:[0,1],name:'Peak',sourceId};
 assert.throws(()=>m.select({rateRoi:{...add,sourceId:'old'}}));
 assert.throws(()=>m.select({rateRoi:{...add,name:' '}}));
 const [row]=m.select({rateRoi:add}).rateRois;
 assert.equal(row.tag,1);
 assert.equal(row.y,undefined);
 const {id}=row;
 await m.poll();
 const first=m.rateSnapshot();
 assert.deepEqual(m.rateSnapshot(String(first.version)),{unchanged:true});
 m.select({range:[4,5],clearHistory:true});
 await m.poll();
 await m.poll();
 assert.deepEqual(first.rows[0].y,[20]);
 assert.deepEqual(m.rateSnapshot().rows[0].y,[20,20,20]);
 m.select({rateRoi:{action:'rename',id,name:'Updated'}});
 assert.equal(m.rateSnapshot().rows[0].name,'Updated');
 m.select({rateRoi:{action:'tag',id,tag:0}});
 await m.poll();
 assert.deepEqual(m.rateSnapshot().rows[0].y,[1]);
 ip='other';
 assert.deepEqual(m.rateSnapshot().rows,[]);
});

test('multiple runs preserve both TAG histories through Start, runtime rollback and rebinning',async()=>{
 let t=0,read;
 const m=createMcsMonitor({live:true,getTarget:()=>({ip:'test'}),reader:()=>read});
 async function poll(a,b,runtimeMs,width=1000){
  read={...state(++t,[a,0],[0,b],0,runtimeMs).spectrum,binWidthNs:width};
  await m.poll();
 }
 await poll(10,20,100);
 for(const [name,range] of [['left',[0,.2]],['right',[.8,1.2]]]){
  m.select({rateRoi:{action:'add',name,range,sourceId:m.snapshot().rateRoiSource}});
 }
 const before=m.snapshot().rateRois;
 await poll(13,24,200);
 // An old read in progress must not become the next run's baseline.
 let finish;
 read=new Promise(resolve=>{finish=resolve;});
 const pending=m.poll();
 m.refreshAfterAcquisitionChange(true);
 finish(state(++t,[100],[200]).spectrum);
 await pending;
 read=state(++t,[150,0],[0,250],1,null).spectrum;
 m.select({channel:1});
 await new Promise(resolve=>setImmediate(resolve));
 await poll(155,256,300);
 await poll(200,300,10);
 await poll(207,308,100);
 await poll(250,350,200,1100);
 await poll(259,360,300,1100);
 assert.deepEqual(m.snapshot().rateRois,before);
 assert.deepEqual(m.rateSnapshot().rows.map(r=>r.y),[
  [3,null,5,null,7,null,9],
  [4,null,6,null,8,null,10]
 ]);
});

test('ROI meter reserves space for the date axis above a wrapping legend',async()=>{
 const {rateLayout}=await import('../public/roi-rates.js');
 const {legend,xaxis,margin}=rateLayout([]);
 assert.equal(legend.yref,'container');
 assert.equal(legend.yanchor,'bottom');
 assert.equal(legend.y,0);
 assert.equal(xaxis.automargin,true);
 assert.ok(margin.b>=100);
});

test('rate legend formats only validated NUBASE formulas and omits unit counts',async()=>{
 const {readFile}=await import('node:fs/promises');
 const {parseNubase}=await import('../public/acquisition.js');
 const {rateLabel}=await import('../public/roi-rates.js');
 const masses=parseNubase(await readFile(new URL('../public/nubase_4.mas20.txt',import.meta.url),'utf8'));
 assert.equal(rateLabel('1Rb85+',masses),'<sup>85</sup>Rb<sup>+</sup>');
 assert.equal(rateLabel('1cs133',masses),'<sup>133</sup>Cs<sup>+</sup>');
 assert.equal(rateLabel('2C12:1O16++',masses),'<sup>12</sup>C<sub>2</sub><sup>16</sup>O<sup>2+</sup>');
 assert.equal(rateLabel('Ta180m+++',masses),'<sup>180m</sup>Ta<sup>3+</sup>');
 for(const name of ['Rb85++++','Rb999+','0C12','Side peak','1Rb85:Unknown'])assert.equal(rateLabel(name,masses),name);
 assert.equal(rateLabel('<b>peak & tail',masses),'&lt;b>peak &amp; tail');
});

test('duplicate ROI names are rejected on add and rename without changing histories',()=>{
 const m=createRoiRates();
 m.update(state(1,[10],[0]),'a');
 const add={action:'add',name:'2C12:O16',range:[0,1],sourceId:m.sourceId};
 m.edit(add);
 m.edit({...add,name:'2C12:O16++'});
 m.edit({...add,name:'Side peak'});
 m.update(state(2,[20],[0]),'a');
 const before=m.snapshot(true);
 for(const name of ['2C12:O16',' 1o16;2c12+ ','SIDE PEAK']){
  assert.throws(()=>m.edit({...add,name,id:m.rows[0].id}),/already exists/);
 }
 assert.throws(()=>m.edit({action:'rename',id:m.rows[1].id,name:'2C12:O16+'}),/already exists/);
 assert.deepEqual(m.snapshot(true),before);
});

test('Update ROI uses current reference timings and each saved TAG, retaining history and sampling the new bins',async()=>{
 const {readFile}=await import('node:fs/promises');
 const {parseNubase}=await import('../public/acquisition.js');
 const masses=parseNubase(await readFile(new URL('../public/nubase_4.mas20.txt',import.meta.url),'utf8'));
 const timingReference={referenceTime:16231.5156,referenceLaps:1000,bValue:16.216493};
 const acquisitionDefaults={tag0Role:'reference',laps:125,unknownNuclide:'Cs133',referenceNuclide:'Rb85'};
 let t=0;
 const monitor=createMcsMonitor({live:true,getTarget:()=>({ip:'test'}),reader:async()=>{
  t++;
  const a=Array(3000).fill(0),b=Array(3000).fill(0);
  a[1]=t;b[2]=2*t;b[2550]=100*t;
  return state(t,a,b).spectrum;
 }});
 monitor.select({range:[0,1]});
 await monitor.poll();
 const sourceId=monitor.snapshot().rateRoiSource;
 for(const [name,x] of [['Rb85',1],['2C12;O16++',2],['Background',3]])
  monitor.select({rateRoi:{action:'add',sourceId,name,range:[x-.5,x+.5]}});
 await monitor.poll();
 const before=monitor.rateSnapshot().rows;
 const mcsEjectionTimes=[2029,2545];
 const update=widthNs=>monitor.select({rateRoi:{action:'recenter',sourceId,widthNs}},{masses,timingReference,acquisitionDefaults,mcsEjectionTimes});
 acquisitionDefaults.unknownCharge=0;
 assert.throws(update,/charge/);
 assert.deepEqual(monitor.rateSnapshot().rows,before);
 acquisitionDefaults.unknownCharge=1;
 assert.deepEqual(update().rateRoiUpdate,{updated:2,skipped:1});
 const after=monitor.rateSnapshot().rows;
 assert.equal(after[0].tag,0);
 assert.equal(after[1].tag,1);
 assert.ok(Math.abs(after[0].range[0]+.5-(15.0226+125*16.216493))<1e-6);
 assert.ok(Math.abs(after[1].range[0]+.5-2549.568833)<1e-6);
 for(const [i,row] of after.entries()){
  assert.equal(row.range[1]-row.range[0],1);
  assert.deepEqual({...row,range:before[i].range},before[i]);
 }
 assert.deepEqual(after[2],before[2]);
 await monitor.poll();
 assert.deepEqual(monitor.rateSnapshot().rows[1].y,[2,100]);
 timingReference.referenceTime+=.25;
 update();
 assert.ok(Math.abs(monitor.rateSnapshot().rows[0].range[0]-after[0].range[0]-.25)<1e-9);
 const shifted=monitor.rateSnapshot().rows;
 for(const invalid of [0,-1,null,'50',Infinity])assert.throws(()=>update(invalid),/positive ROI width/);
 assert.deepEqual(monitor.rateSnapshot().rows,shifted);
 update(62.5);
 update();
 const resized=monitor.rateSnapshot().rows;
 for(const i of [0,1]){
  const center=(shifted[i].range[0]+shifted[i].range[1])/2;
  assert.deepEqual(resized[i],{...shifted[i],range:[center-.03125,center+.03125]});
 }
 assert.deepEqual(resized[2],shifted[2]);
 mcsEjectionTimes[0]+=16.215;
 update();
 const changed=monitor.rateSnapshot().rows;
 assert.ok(Math.abs(changed[0].range[0]-resized[0].range[0]-timingReference.bValue)<1e-8);
 assert.deepEqual(changed[1],resized[1]);
 mcsEjectionTimes[1]=null;
 assert.deepEqual(update().rateRoiUpdate.acquisitionRoles,['analyte']);
 assert.deepEqual(monitor.rateSnapshot().rows[0],changed[0]);
 mcsEjectionTimes[0]=null;
 assert.deepEqual(update().rateRoiUpdate.acquisitionRoles,['reference','analyte']);
 assert.deepEqual(monitor.rateSnapshot().rows[0],resized[0]);
});

test('Clear all ROI checks the confirmed list and only clears shared named rates',async()=>{
 let t=0;
 const monitor=createMcsMonitor({live:true,getTarget:()=>({ip:'test'}),reader:async()=>state(++t,[t,0],[0,t]).spectrum});
 await monitor.poll();
 const sourceId=monitor.snapshot().rateRoiSource;
 const add=(name,range)=>monitor.select({rateRoi:{action:'add',sourceId,name,range}});
 monitor.select({roi:[0,.5]});
 const first=add('Rb85',[0,.5]);
 const clear=s=>monitor.select({rateRoi:{action:'clearAll',ids:s.rateRois.map(r=>r.id)}});
 add('Background',[.8,1.1]);
 await monitor.poll();
 const before=monitor.snapshot();
 assert.throws(()=>clear(first),/list changed/);
 assert.deepEqual(monitor.rateSnapshot().rows.map(r=>r.y),[[1],[1]]);
 const after=clear(before);
 assert.deepEqual(after.rateRois,[]);
 assert.deepEqual(after.roi,before.roi);
 assert.deepEqual(after.rate,before.rate);
 assert.ok(after.version>before.version);
 await monitor.poll();
 assert.deepEqual(monitor.rateSnapshot().rows,[]);
 assert.equal(add('Rb85',[0,.5]).rateRois.length,1);
});

test('ROI counting errors use new events and actual elapsed seconds, including gaps and TAG resets',()=>{
 const model=createRoiRates();
 model.update(state(1,[0],[100]),'a');
 model.add([0,.5],'peak');
 model.update(state(3,[0],[109]),'a');
 model.update(state(3.5,[0],[113]),'a');
 model.update(state(5,[0],[113]),'a');
 model.update(state(6,[0],[2]),'a');
 model.update(state(9,[0],[18]),'a');
 const [row]=model.snapshot(true);
 assert.deepEqual(row.y,[4.5,8,0,null,16/3]);
 assert.deepEqual(row.rateSigma,[1.5,4,0,null,4/3]);
 assert.equal(model.snapshot()[0].rateSigma,undefined);
 model.switchTag(model.rows[0]);
 assert.deepEqual(model.snapshot(true)[0].rateSigma,[]);
 assert.equal(row.rateSigma.length,5);
});

test('explicit molecular TAG overrides dominance and duplicate checks protect each TAG history',()=>{
 const m=createRoiRates();
 m.update(state(1,[1000],[1]),'a');
 const input={action:'add',range:[0,.5],name:'2C12:O16',sourceId:m.sourceId};
 m.edit({...input,tag:1});
 m.edit({...input,name:'1o16;2c12+',tag:0});
 m.edit({...input,name:'Cs133',tag:1});
 m.update(state(3,[1010],[7]),'a');
 const before=m.snapshot(true);
 assert.deepEqual(before.map(r=>[r.tag,r.y]),[[1,[3]],[0,[5]],[1,[3]]]);
 assert.throws(()=>m.edit({...input,tag:3}),/Invalid/);
 assert.throws(()=>m.edit(input),/already exists on TAG0/);
 assert.throws(()=>m.edit({...input,tag:1}),/already exists on TAG1/);
 assert.throws(()=>m.edit({action:'tag',id:before[0].id,tag:0}),/already exists on TAG0/);
 assert.throws(()=>m.edit({action:'rename',id:before[2].id,name:input.name}),/already exists on TAG1/);
 assert.deepEqual(m.snapshot(true),before);
});
