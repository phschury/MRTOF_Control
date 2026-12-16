import {bindAmplitudeInput,bindFrequencyInput} from '../public/trap-voltages.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {writeScanAfg,afgModel,writeAfgPhase,readAfg,readInstek,allowedAmplitude} from '../afg.js';
import {afgStatus,formatAfgDecimal,populateAfgInputs} from '../public/afg-status.js';
import {createApp} from '../server.js';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('Instek CH1 uses only queries and parses fragmented replies',async()=>{
 const commands=[];
 const replies=['VPP','"SIN +5.000E+06,+3.000E-01,-2.5E+00"','ON','-1.20E+02','1'];
 const server=net.createServer(socket=>socket.on('data',data=>{
  commands.push(data.toString());
  const line=replies.shift();
  socket.write(line.slice(0,1));
  setTimeout(()=>socket.write(line.slice(1)+'\r\n'),5);
 }));
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const data=await readAfg({ip:'192.0.2.1',model:afgModel},target=>{
   assert.deepEqual(target,{host:'192.0.2.1',port:1026});
   return net.createConnection(server.address().port,'127.0.0.1');
  });
  assert.deepEqual(commands,['SOUR1:VOLT:UNIT?\n','SOUR1:APPL?\n','SOUR1:BURS:STAT?\n','SOUR1:BURS:PHAS?\n','OUTP1?\n']);
  assert.deepEqual(data,{waveform:'SIN',frequencyHz:5e6,amplitude:.3,amplitudeUnit:'VPP',burst:true,phaseDeg:-120,outputActive:true});
 }finally{server.close();}
});

test('burst off and pulse omit phase, invalid readings fail',async()=>{
 for(const values of [['DBM','SQU,100,-3,0','0','ON'],['VRMS','PULS 100,1,0','1','OFF']]){
  assert.equal((await readInstek(()=>values.shift())).phaseDeg,null);
 }
 await assert.rejects(readInstek(()=> 'bogus'),/unit/);
 const bad=['VPP','SIN 10,NaN,0'];
 await assert.rejects(readInstek(()=>bad.shift()),/numeric/);
});

test('only finite in-range amplitudes with an explicit trap limit are allowed',()=>{
 const prefs={flatAfgMaxVpp:'0.3'};
 assert.ok(allowedAmplitude(prefs,'flat',.3));
 for(const value of [-1,NaN,Infinity,.30001])assert.ok(!allowedAmplitude(prefs,'flat',value));
 assert.ok(!allowedAmplitude(prefs,'reference',.1));
 assert.ok(!allowedAmplitude({flatAfgMaxVpp:''},'flat',0));
});


test('AFG differences exclude both tolerance boundaries and missing or incompatible values',()=>{
 const check=(frequencyHz,amplitude,vpp,amplitudeUnit='VPP')=>
  afgStatus({frequencyHz,amplitude,amplitudeUnit,waveform:'SIN'},1.001,vpp);
 const ok={frequency:false,amplitude:false,error:''};
 assert.deepEqual(check(1002000,.31,.3),ok);
 assert.deepEqual(check(1000000,1.98,2),ok);
 assert.deepEqual(check(1002001,.310001,.3),{...ok,frequency:true,amplitude:true});
 assert.deepEqual(check(999999,1.979,2),{...ok,frequency:true,amplitude:true});
 assert.deepEqual(check(null,2,.1,'VRMS'),ok);
 assert.deepEqual(afgStatus({waveform:'SINE',frequencyHz:1e6,amplitude:1,amplitudeUnit:'VPP'},NaN,NaN),ok);
 assert.match(afgStatus({waveform:'SQU'},1,1).error,/SQU/);
 assert.match(afgStatus({error:'timeout'},1,1).error,/offline/);
 assert.deepEqual(afgStatus(undefined,1,1),ok);
});

test('live server polls independently of browsers and replays the latest result',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'afg-poll-'));
 const settingsFile=join(dir,'settings.json');
 await writeFile(settingsFile,JSON.stringify({devicePreferences:{flatAfgIP:'192.0.2.1',flatAfgModel:afgModel}}));
 let tick,calls=0;
 const realInterval=globalThis.setInterval;
 t.mock.method(globalThis,'setInterval',(fn,ms,...args)=>{
  if(ms===300000)tick=fn;
  return realInterval(fn,ms,...args);
 });
 const server=createApp({live:true,settingsFile,afgReader:async()=>{
  if(++calls===2)throw Error('offline');
  return {waveform:'SIN'};
 }});
 try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  await tick();
  assert.equal(calls,2);
  const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/acquisition/events?controls=1',
   {signal:AbortSignal.timeout(2000)});
  const reader=res.body.getReader();
  let stream='';
  while(!stream.includes('"offline"')){
   const {value,done}=await reader.read();
   if(done)break;
   stream+=Buffer.from(value).toString();
  }
  await reader.cancel();
  assert.match(stream,/"key":"afg".*"flat":\{"channel":1,"error":"offline"\}/);
  assert.equal(calls,2);
 }finally{
  server.closeAllConnections();
  server.close();
  await rm(dir,{recursive:true,force:true});
 }
});

test('channel 2 uses CH2 for all GW Instek queries',async()=>{
 const commands=[], replies=['VPP','SIN 1E6,1,0','1','90','0'];
 const data=await readInstek(command=>{commands.push(command);return replies.shift();},2);
 assert.equal(data.outputActive,false);
 assert.match(afgStatus(data,1,1).error,/output is off/);
 assert.deepEqual(commands,['SOUR2:VOLT:UNIT?','SOUR2:APPL?','SOUR2:BURS:STAT?','SOUR2:BURS:PHAS?','OUTP2?']);
 await assert.rejects(readInstek(()=>assert.fail(),0),/Invalid AFG channel/);
});

test('output state is independent of burst and waveform warnings',async()=>{
 const replies=['VPP','SQU 1E6,1,0','OFF','OFF'];
 const data=await readInstek(()=>replies.shift());
 assert.match(afgStatus(data,1,1).error,/SQU.*output is off/);
 assert.equal(afgStatus({...data,waveform:'SIN',outputActive:true},1,1).error,'');
 const bad=['VPP','SIN 1E6,1,0','0','UNKNOWN'];
 await assert.rejects(readInstek(()=>bad.shift()),/Invalid AFG output status/);
});

test('AFG readings seed empty fields, preserve poll comparisons and refresh on demand',()=>{
 const fields={};
 const get=id=>fields[id]??={value:'',max:'2'};
 const data={frequencyHz:1250000,amplitude:.5,amplitudeUnit:'VPP',burst:true,phaseDeg:0};
 for(const trap of ['reference','flat','analyte']){
  populateAfgInputs(trap,data,get);
  assert.equal(get(trap+'-frequency').value,'1.250');
  assert.equal(get(trap+'-v-afg').value,'0.500');
 }
 assert.equal(Object.keys(fields).length,7);
 assert.equal(get('flat-phase').value,'0');
 const next={...data,frequencyHz:2e6,amplitude:1,phaseDeg:-90};
 populateAfgInputs('flat',next,get);
 assert.equal(get('flat-frequency').value,'1.250');
 assert.equal(get('flat-v-afg').value,'0.500');
 populateAfgInputs('flat',next,get,true);
 assert.equal(get('flat-frequency').value,'2.000');
 assert.equal(get('flat-v-afg').value,'1.000');
 assert.equal(get('flat-phase').value,'-90');
});

test('unavailable and incompatible AFG values never become setpoints',()=>{
 const fields={};
 const get=id=>fields[id]??={value:'',max:'1'};
 for(const data of [{error:'offline'},{amplitudeUnit:'DBM',amplitude:0},
  {frequencyHz:null,amplitudeUnit:'VPP',amplitude:2,burst:false,phaseDeg:70}]){
  populateAfgInputs('flat',data,get,true);
 }
 assert.ok(Object.values(fields).every(field=>field.value===''));
 get('flat-v-afg').disabled=true;
 populateAfgInputs('flat',{amplitudeUnit:'VPP',amplitude:2},get);
 assert.equal(get('flat-v-afg').value,'2.000');
});

test('frequency display keeps the kHz digit and any finer precision',()=>{
 assert.equal(formatAfgDecimal(1.25),'1.250');
 assert.equal(formatAfgDecimal(1.2505),'1.2505');
 assert.equal(formatAfgDecimal(1.000001),'1.000001');
 const field={value:''};
 populateAfgInputs('flat',{frequencyHz:1250123},()=>field);
 assert.equal(field.value,'1.250123');
 assert.equal(formatAfgDecimal(0),'0.000');
 assert.equal(formatAfgDecimal(NaN),'');
});

test('scan setters address only the selected source and verify frequency in Hz and amplitude in Vpp',async()=>{
 const target={ip:'192.0.2.1',model:afgModel,channel:2};
 const commands=[];
 const connect=reply=>()=>({
  setEncoding(){},destroy(){},write(message){commands.push(message.trim());},
  async *[Symbol.asyncIterator](){for(const line of ['VPP','SIN 1E6,1,0','ON','0','ON',reply])yield line+'\n';},
 });
 await writeScanAfg(target,'frequency',1.025,connect('1025000'));
 assert.deepEqual(commands.slice(-2),['SOUR2:FREQ 1025000','SOUR2:FREQ?']);
 await writeScanAfg(target,'amplitude',0.25,connect('0.25'));
 assert.deepEqual(commands.slice(-2),['SOUR2:AMPL 0.25','SOUR2:AMPL?']);
 await assert.rejects(writeScanAfg(target,'amplitude',0.25,connect('0.5')),/readback/);
});

test('phase writes use only the selected burst channel and require matching readback',async()=>{
 const target={ip:'192.0.2.1',model:afgModel,channel:2};
 const commands=[];
 const connect=(...responses)=>()=>({
  setEncoding(){},destroy(){},
  write(message){commands.push(message.trim());},
  async *[Symbol.asyncIterator](){for(const response of responses)yield response+'\n';},
 });
 const before=['VPP','SIN 1E6,1,0','ON','0','ON'];
 const data=await writeAfgPhase(target,-12.5,connect(...before,'-12.5'));
 assert.equal(data.phaseDeg,-12.5);
 assert.deepEqual(commands.filter(line=>!line.endsWith('?')),['SOUR2:BURS:PHAS -12.5']);
 assert.equal(commands.at(-1),'SOUR2:BURS:PHAS?');
 await assert.rejects(writeAfgPhase(target,10,connect(...before,'0')),/read back/);
 commands.length=0;
 for(const state of [['SIN 1E6,1,0','OFF'],['PULS 1E6,1,0','ON']]){
  await assert.rejects(writeAfgPhase(target,90,connect('VPP',...state,'1')),/unavailable/);
 }
 assert.ok(commands.every(line=>line.endsWith('?')));
});

test('amplitude arrows never step more than 10 mV, even before caret clamping',()=>{
 const field=Object.assign(new EventTarget(),{
  max:'2', value:'1.250', selectionStart:0, selectionEnd:0,
  setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;},
  setCustomValidity(message){this.message=message;},
 });
 let commits=0;
 bindAmplitudeInput(field,()=>commits++);
 const press=key=>field.dispatchEvent(Object.assign(new Event('keydown',{cancelable:true}),{key}));
 field.dispatchEvent(new Event('click'));
 assert.equal(field.selectionStart,4);
 assert.equal(press('ArrowLeft'),false);
 assert.equal(press('Home'),false);
 assert.equal(field.selectionStart,4);
 for(const [value,caret,key,expected] of [
  ['1.250',0,'ArrowUp','1.260'],['1.250',5,'ArrowDown','1.249'],
  ['1.2501',6,'ArrowUp','1.2502'],['',0,'ArrowUp','0.010'],
  ['1',0,'ArrowDown','0.990'],['.5',1,'ArrowUp','0.510'],
  ['0.001',4,'ArrowDown','0.001'],['1.999',0,'ArrowUp','1.999'],
  ['1e0',0,'ArrowUp','1e0'],
 ]){
  field.value=value;
  field.setSelectionRange(caret,caret);
  press(key);
  assert.equal(field.value,expected);
 }
 assert.equal(commits,0);
 field.value='1.2';
 press('Enter');
 assert.equal(field.value,'1.200');
 assert.equal(commits,1);
 field.value='2.1';
 field.dispatchEvent(new Event('change'));
 assert.equal(field.value,'');
});

test('frequency controls stop at 10 kHz and preserve finer MHz digits on Enter',()=>{
 const field=Object.assign(new EventTarget(),{
  value:'12.345678', selectionStart:0, selectionEnd:0,
  setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;},
  setCustomValidity(message){this.message=message;},
 });
 let comparisons=0;
 bindFrequencyInput(field,()=>comparisons++);
 const press=key=>field.dispatchEvent(Object.assign(new Event('keydown',{cancelable:true}),{key}));
 field.dispatchEvent(new Event('click'));
 assert.equal(field.selectionStart,5);
 assert.equal(press('ArrowLeft'),false);
 assert.equal(press('Home'),false);
 field.setSelectionRange(0,0);
 press('ArrowUp');
 assert.equal(field.value,'12.355678');
 field.setSelectionRange(6,6);
 press('ArrowDown');
 assert.equal(field.value,'12.354678');
 press('Enter');
 assert.equal(field.value,'12.354678');
 assert.equal(comparisons,1);
 field.value='';
 field.setSelectionRange(0,0);
 press('ArrowUp');
 assert.equal(field.value,'0.010');
 field.value='1.2';
 press('Enter');
 assert.equal(field.value,'1.200');
});
