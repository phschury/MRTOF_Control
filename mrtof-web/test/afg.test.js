import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {afgModel,readAfg,readInstek,allowedAmplitude} from '../afg.js';
import {afgStatus} from '../public/afg-status.js';
import {createApp} from '../server.js';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('Instek CH1 uses only queries and parses fragmented replies',async()=>{
 const commands=[];
 const replies=['VPP','"SIN +5.000E+06,+3.000E-01,-2.5E+00"','ON','-1.20E+02'];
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
  assert.deepEqual(commands,['SOUR1:VOLT:UNIT?\n','SOUR1:APPL?\n','SOUR1:BURS:STAT?\n','SOUR1:BURS:PHAS?\n']);
  assert.deepEqual(data,{waveform:'SIN',frequencyHz:5e6,amplitude:.3,amplitudeUnit:'VPP',burst:true,phaseDeg:-120});
 }finally{server.close();}
});

test('burst off and pulse omit phase, invalid readings fail',async()=>{
 for(const values of [['DBM','SQU,100,-3,0','0'],['VRMS','PULS 100,1,0','1']]){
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
  assert.match(stream,/"key":"afg".*"flat":\{"error":"offline"\}/);
  assert.equal(calls,2);
 }finally{
  server.closeAllConnections();
  server.close();
  await rm(dir,{recursive:true,force:true});
 }
});
