import test from 'node:test';
import assert from 'node:assert/strict';
import {get} from 'node:http';
import net from 'node:net';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp,defaultBindHost} from '../server.js';
import {compile,exchange} from '../protocol.js';
import {calculate} from '../public/calculator.js';
import {previewBN2VetoRegisters} from '../bn2-veto.js';
const seed=JSON.parse(await readFile(new URL('../public/seed.json',import.meta.url)));
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r(s.address().port)));
const close=s=>new Promise(r=>s.close(r));
test('Linux defaults to the wired IPv4 address and falls back to loopback',()=>{
 const wifi={address:'192.0.2.20',family:'IPv4',internal:false};
 const wired={address:'192.0.2.10',family:'IPv4',internal:false};
 const wiredV6={address:'fe80::1',family:'IPv6',internal:false};
 assert.equal(defaultBindHost({wlan0:[wifi],eth0:[wiredV6,wired]},'linux'),wired.address);
 assert.equal(defaultBindHost({enx1234abcd:[wired]},'linux'),wired.address);
 assert.equal(defaultBindHost({wlan0:[wifi],eth0:[wiredV6]},'linux'),'127.0.0.1');
 assert.equal(defaultBindHost({en0:[wired]},'darwin'),'127.0.0.1');
});
test('HTTP accepts the configured LAN Host and rejects unrelated hosts',async()=>{
 const server=createApp({host:'192.0.2.10'});
 const port=await listen(server);
 const statusFor=host=>new Promise((resolve,reject)=>{
  get({hostname:'127.0.0.1',port,path:'/api/session',headers:{Host:host}},response=>{
   response.resume();
   resolve(response.statusCode);
  }).on('error',reject);
 });
 try{
  assert.equal(await statusFor('192.0.2.10'),200);
  assert.equal(await statusFor(`192.0.2.10:${port}`),200);
  assert.equal(await statusFor(`127.0.0.1:${port}`),200);
  assert.equal(await statusFor('unrelated.example'),403);
 }finally{await close(server);}
});
const referenceTicks=seed.one_shot_ticks.slice();
referenceTicks.splice(50,2,10472054,10476054);
test('calculator matches legacy reference with BN2 in slots 50 and 51',()=>{
 assert.deepEqual(calculate(seed.parameters),referenceTicks);
});
test('word order, bounds, wrapping and invalid values',()=>{
 const ticks=seed.one_shot_ticks.slice();ticks[0]=0xffffffff;ticks[2]=0x12345678;
 assert.deepEqual(compile({ticks}).slice(4,6),[{address:4,value:0x5678},{address:5,value:0x1234}]);
 for(const bad of [NaN,Infinity,-1,4294967296,1.5,'2']){const t=ticks.slice();t[2]=bad;assert.throws(()=>compile({ticks:t}));}
 assert.throws(()=>compile({ticks:[1]}));ticks[2]=ticks[0];assert.throws(()=>compile({ticks}));
});
test('HTTP never contacts device except explicit actions; stage/read/activate gates',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-gates-'));
 const sent=[],mem=new Map();const server=createApp({settingsFile:join(dir,'settings.json'),live:true,transport:async(t,commands)=>{sent.push(...commands);return commands.map(c=>{const a=parseInt(c.slice(1,3),16),old=mem.get(a)||0;if(c[0]==='W')mem.set(a,parseInt(c.slice(3),16));return old;});}});
 const port=await listen(server),base=`http://127.0.0.1:${port}`;
 try{
  const {token}=await(await fetch(base+'/api/session')).json();for(const path of ['/','/app.js','/calculator.js','/seed.json'])assert.equal((await fetch(base+path)).status,200);assert.deepEqual(sent,[]);
  const post=async(path,b)=>{const r=await fetch(base+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-MRTOF-Token':token},body:JSON.stringify({ip:'127.0.0.1',port:4001,...b})});return {status:r.status,...await r.json()};};
  assert.equal((await post('read',{})).status,400);assert.equal(sent.length,0);
  const parameters={...seed.parameters,BNon2:-8,BNwidth2:30,alignRF:true,vetoR:2,vetoT:4};
  for(const vetoT of [null,-1,parameters.M_Period]){
   assert.equal((await post('calculate',{parameters:{...parameters,vetoT}})).status,400);
  }
  assert.equal(sent.length,0);
  const candidate=await post('calculate',{parameters});
  assert.equal(candidate.status,200);
  const basic=calculate({...parameters,alignRF:false});
  assert.notEqual(candidate.ticks[30],basic[30]);
  assert.notEqual(candidate.ticks[40],basic[40]);
  assert.ok(Math.abs((candidate.ticks[38]-candidate.ticks[28])/200-parameters.FT1eje2FT2eje)<0.005001);
  const shuntingTicks=Math.trunc(parameters.rfoff2eje*200/parameters.FTrfclk);
  assert.equal(candidate.ticks[28]-candidate.ticks[31],shuntingTicks);
  assert.equal(candidate.ticks[38]-candidate.ticks[41],shuntingTicks);
  for(const [on,off] of [[30,31],[40,41]]){
   const cycles=(candidate.ticks[off]-candidate.ticks[on])*parameters.FTrfclk/200;
   assert.ok(Math.abs(cycles-Math.round(cycles))<=parameters.FTrfclk/200);
  }
  const vetoTicks=[
   candidate.ticks[28]-400,candidate.ticks[29]+800,
   candidate.ticks[38]-400,candidate.ticks[39]+800,
  ];
  assert.deepEqual(candidate.ticks.slice(52,56),vetoTicks);
  assert.deepEqual(calculate(seed.parameters).slice(52,56),[0,0,0,0]);
  const wrapped=calculate({...parameters,vetoR:candidate.ticks[28]/200+1});
  assert.equal(wrapped[52],wrapped[0]-200);
  assert.equal(candidate.ticks[50],candidate.ticks[38]-1600);
  assert.equal(candidate.ticks[51],candidate.ticks[50]+6000);
  assert.equal(Number(candidate.outputs.find(output=>output.name==='BN').value),0x1800000);
  const staged=await post('stage',{ticks:candidate.ticks,parameters,ack:true});assert.equal(staged.status,200);assert.equal(sent.length,128);assert(sent.every(c=>/^W[0-9A-F]{6}\r\n$/.test(c)));
  assert.deepEqual(vetoTicks.map((_,i)=>mem.get(104+i*2)+65536*mem.get(105+i*2)),vetoTicks);
  assert.equal((await post('activate',{id:staged.id,confirm:'ACTIVATE'})).status,400);assert.equal(sent.length,128);
  const read=await post('read',{explicitRead:true});assert.equal(read.verified,true);assert.equal(read.durations.vetoR,2);assert.equal(read.durations.vetoT,4);assert.equal(read.durations.BNon2,-8);assert.equal(read.durations.BNwidth2,30);assert.equal(read.durations.FTcool1,seed.parameters.FTcool1);assert.equal(sent.filter(c=>c[0]==='R').length,162);
  assert.equal((await post('activate',{id:read.id,confirm:'ACTIVATE',ip:'127.0.0.2'})).status,400);
  assert.equal((await post('activate',{id:read.id,confirm:'ACTIVATE'})).status,200);assert.equal(sent.at(-1),'Z00\r\n');
  assert.equal((await post('activate',{id:read.id,confirm:'ACTIVATE'})).status,400);
 }finally{await close(server);await rm(dir,{recursive:true});}
});
test('TCP buffers fragmented CR replies, handles old write values',async()=>{
 const got=[];const server=net.createServer(s=>{let b='';s.on('data',d=>{b+=d;let i;while((i=b.indexOf('\n'))>=0){got.push(b.slice(0,i+1));b=b.slice(i+1);s.write('AB');setTimeout(()=>s.write('CD\r'),5);}});});
 const port=await listen(server);try{assert.deepEqual(await exchange({ip:'127.0.0.1',port},['W001234\r\n','R00\r\n']),[0xabcd,0xabcd]);assert.equal(got.length,2);}finally{await close(server);}
});
for(const [label,respond]of [['malformed',s=>s.end('oops\r')],['EOF',s=>s.end()],['timeout',s=>{}]])test('TCP rejects '+label,async()=>{
 const sockets=[];const server=net.createServer(s=>{sockets.push(s);s.on('data',()=>respond(s));});const port=await listen(server);try{await assert.rejects(exchange({ip:'127.0.0.1',port},['R00\r\n'],{timeout:40}),error=>{assert.equal(error.details.target.port,port);assert.equal(error.details.connected,true);assert.equal(error.details.command,'R00');assert.equal(error.details.completed,0);assert.equal(error.code,{malformed:'INVALID_REPLY',EOF:'DEVICE_EOF',timeout:'DEVICE_TIMEOUT'}[label]);return true;});}finally{sockets.forEach(s=>s.destroy());await close(server);}
});
test('partial upload invalidates activation and does not retry',async()=>{
 let calls=0;const server=createApp({live:true,transport:async()=>{calls++;throw Error('partial write');}});const port=await listen(server);try{const base=`http://127.0.0.1:${port}`,{token}=await(await fetch(base+'/api/session')).json();const r=await fetch(base+'/api/stage',{method:'POST',headers:{'Content-Type':'application/json','X-MRTOF-Token':token},body:JSON.stringify({ip:'127.0.0.1',port:4001,ticks:seed.one_shot_ticks,ack:true})});assert.equal(r.status,400);assert.equal(calls,1);}finally{await close(server);}
});
test('ported server calculates named timings without device traffic and saves parameters',async()=>{
 const {mkdtemp,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const dir=await mkdtemp(join(tmpdir(),'mrtof-test-'));const file=join(dir,'settings.json');let calls=0;const server=createApp({settingsFile:file,live:true,transport:async()=>{calls++;throw Error('Unexpected device access');}});const port=await listen(server);try{const base=`http://127.0.0.1:${port}`,{token}=await(await fetch(base+'/api/session')).json();const initial=await(await fetch(base+'/api/parameters')).json();assert.deepEqual(initial.ticks,referenceTicks);assert.equal(initial.timings.Period,80000);const parameters={...seed.parameters,FT1DTW:11};for(const path of ['calculate','save']){const r=await fetch(base+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-MRTOF-Token':token},body:JSON.stringify({parameters})});assert.equal(r.status,200);const data=await r.json();assert.deepEqual(data.ticks,calculate(parameters));}assert.deepEqual(JSON.parse(await readFile(file)).parameters,parameters);assert.equal(calls,0);const r=await fetch(base+'/api/calculate',{method:'POST',headers:{'Content-Type':'application/json','X-MRTOF-Token':token},body:JSON.stringify({parameters:{M_Period:1}})});assert.equal(r.status,400);}finally{await close(server);await rm(dir,{recursive:true});}
});
for(const chunks of [['\r08FF'],['\r','08','FF'],['08FF'],['\r08FF\r'],['\r','08','FF','\r'],['\r\n\r','08FF','\r','\n'],['08FF\r']])test('accept padded/fragmented hardware reply '+JSON.stringify(chunks),async()=>{
 const commands=[];const pending=new Set();const sockets=[];
 const server=net.createServer(s=>{sockets.push(s);let input='';s.on('data',d=>{input+=d.toString();let end;while((end=input.indexOf('\n'))>=0){commands.push(input.slice(0,end+1));input=input.slice(end+1);chunks.forEach((chunk,i)=>{const timer=setTimeout(()=>{pending.delete(timer);if(!s.destroyed)s.write(chunk);},i*5);pending.add(timer);});}});});
 const port=await listen(server);try{assert.deepEqual(await exchange({ip:'127.0.0.1',port},['R00\r\n','R01\r\n']),[0x08ff,0x08ff]);assert.deepEqual(commands,['R00\r\n','R01\r\n']);}finally{pending.forEach(clearTimeout);sockets.forEach(s=>s.destroy());await close(server);}
});
for(const reply of ['\rZZZZ\r','\r08FF1234\r','\r08FF\r1234\r','\r\n'.repeat(140)])test('reject padded invalid response '+JSON.stringify(reply.slice(0,25)),async()=>{
 const server=net.createServer(s=>s.on('data',()=>s.end(reply)));const port=await listen(server);try{await assert.rejects(exchange({ip:'127.0.0.1',port},['R00\r\n']),{code:'INVALID_REPLY'});}finally{await close(server);}
});
test('readback chart uses hardware timing words, masks and XOR without changing candidate',async()=>{
 const {chartFromReadback}=await import('../public/readback.js');const {addresses}=await import('../protocol.js');const words=Object.fromEntries(addresses.map(a=>[a,0]));
 const put=(a,v)=>{words[a]=v%65536;words[a+1]=Math.floor(v/65536);};
 put(0,0xf1234567);put(4,123456);put(132,0x80000001);put(134,42);put(198,0x8001);
 const original=JSON.stringify(seed.outputs);const chart=chartFromReadback(words,seed.outputs);
 assert.equal(chart.ticks[0],0xf1234567);assert.equal(chart.ticks[2],123456);assert.equal(chart.outputs[0].value,0x80000001);assert.equal(chart.outputs[1].value,42);assert.equal(chart.outputs[0].xorMask,1);assert.equal(chart.outputs[1].xorMask,0);assert.equal(chart.outputs[15].xorMask,1);assert.equal(JSON.stringify(seed.outputs),original);
 delete words[1];assert.throws(()=>chartFromReadback(words,seed.outputs),/readback word/);
});
test('BN2 can cross the period boundary and recover its effective timing',async()=>{
 const {durationsFromTicks}=await import('../public/durations.js');
 const ticks=calculate({...seed.parameters,BNon2:27630.52,BNwidth2:10});
 assert.deepEqual(ticks.slice(50,52),[15999000,1000]);
 assert.doesNotThrow(()=>compile({ticks}));
 const durations=durationsFromTicks(ticks);
 assert.equal(durations.BNon2,27630.52);
 assert.equal(durations.BNwidth2,10);
});

test('recover shared veto margins across cycle wrap and omit ambiguous windows',async()=>{
 const {durationsFromTicks}=await import('../public/durations.js');
 const parameters={...seed.parameters,vetoT:0};
 const basic=calculate(seed.parameters);
 parameters.vetoR=basic[28]/200+1;
 const ticks=calculate(parameters);
 assert.equal(ticks[52],ticks[0]-200);
 const recovered=durationsFromTicks(ticks);
 assert.equal(recovered.vetoR,parameters.vetoR);
 assert.equal(recovered.vetoT,0);
 for(const changed of [basic,ticks.map((tick,slot)=>slot===54?tick+1:tick),ticks.map((tick,slot)=>slot===53?ticks[28]-1:tick)]){
  assert.equal(durationsFromTicks(changed).vetoR,undefined);
  assert.equal(durationsFromTicks(changed).vetoT,undefined);
 }
});

test('reconstruct identifiable durations and leave ambiguous inputs absent',async()=>{
 const {durationsFromTicks}=await import('../public/durations.js');
 const actual=durationsFromTicks(seed.one_shot_ticks);
 const splitTicks=calculate({...seed.parameters,MTejeW2:258});
 assert.deepEqual(splitTicks.flatMap((tick,slot)=>tick===referenceTicks[slot]?[]:[slot]),[45]);
 const splitWidths=durationsFromTicks(splitTicks);
 assert.ok(Math.abs(splitWidths.MTejeW-seed.parameters.MTejeW)<=0.005);
 assert.ok(Math.abs(splitWidths.MTejeW2-258)<=0.005);
 assert.equal(actual.FTejeLead,seed.parameters.FTejeLead);
 const panelTicks=seed.one_shot_ticks.slice();
 for(const [slot,us] of [[0,49999.995],[9,6302],[11,11302],[21,31302],[23,36302],[28,10283],[38,35283]]){
  panelTicks[slot]=Math.round(us*200);
 }
 const measured=durationsFromTicks(panelTicks);
 assert.equal(measured.FTejeLead,1019);
 assert.equal(measured.FTcool1,5000);
 assert.equal(measured.FTcool2,5000);
 panelTicks[38]+=200;
 const mismatchLead=durationsFromTicks(panelTicks);
 assert.equal(mismatchLead.FTejeLead,undefined);
 assert.equal(mismatchLead.FTcool2,5000);
 for(const [name,value]of Object.entries(actual).filter(([name])=>!['fQTacc','fQTthru','rQTthru','FTthru1','FTthru2','shuntingDelay'].includes(name)))assert(Math.abs(value-seed.parameters[name])<=0.011,`${name}: ${value}`);
 for(const name of ['FTrfclk','rfoff2eje','rf2acc','BNon2','BNwidth2','Ma'])assert(!Object.hasOwn(actual,name),name);
 assert.equal(actual.FTthru1,32373.48);
 assert.equal(actual.FTthru2,31626.52);
 assert.equal(actual.shuntingDelay,0.455);
 assert.equal(actual.toffset,100);
 const wrongOffset=seed.one_shot_ticks.slice();
 wrongOffset[25]++;
 assert.equal(durationsFromTicks(wrongOffset).toffset,undefined);
 wrongOffset[25]--;
 wrongOffset[3]++;
 assert.equal(durationsFromTicks(wrongOffset).toffset,undefined);
 const mismatched=seed.one_shot_ticks.slice();
 mismatched[41]+=10;
 assert.equal(durationsFromTicks(mismatched).shuntingDelay,undefined);
 assert.equal(actual.rQTthru,58500);
 assert.equal(actual.fQTacc,13001);
 assert.equal(actual.fQTthru,58499);
 const wrapped=seed.one_shot_ticks.map((tick,i)=>i===0?tick:(tick+9000000)%seed.one_shot_ticks[0]);
 const wrappedDurations=durationsFromTicks(wrapped);
 for(const name of ['FTcool1','FTcool2','FTejeLead','FTthru1','FTthru2'])assert.equal(wrappedDurations[name],actual[name]);
 for(const prefix of ['fQT','rQT']){
  const names=['acc','cool','eje','thru'].map(phase=>prefix+phase);
  assert.equal(names.reduce((sum,name)=>sum+actual[name],0),actual.M_Period);
  for(const name of names)assert.equal(wrappedDurations[name],actual[name]);
 }
 assert.equal(actual.M_Period,80000);assert.equal(actual.MTinjW,200);assert.equal(actual.FT1eje2MTinj,-185.7);
 assert.deepEqual(durationsFromTicks(Array(64).fill(0)),{});
 const mismatch=seed.one_shot_ticks.slice();mismatch[39]+=200;assert(!Object.hasOwn(durationsFromTicks(mismatch),'FTejeW'));
});

test('BN2-veto API previews formula edges without staging or replacing basic parameters', async()=>{
 let deviceCalls=0;
 const server=createApp({live:true,transport:async()=>{deviceCalls++;throw Error('Unexpected device traffic');}});
 const port=await listen(server);
 try {
  const base=`http://127.0.0.1:${port}`;
  const {token}=await (await fetch(base+'/api/session')).json();
  const post=(route,body)=>fetch(base+'/api/'+route,{
   method:'POST',
   headers:{'Content-Type':'application/json','X-MRTOF-Token':token},
   body:JSON.stringify(body),
  });
  const parameters={...seed.parameters,MTejeW2:251,extra:[0,0,0,0,2,4]};
  const request={profile:'bn2-veto',parameters};
  const response=await post('calculate',request);
  assert.equal(response.status,200);
  const result=await response.json();
  assert.equal(result.stageable,false);
  assert.equal(result.clockMHz,200);
  assert.equal(result.ticks,undefined);
  assert.equal(result.fpgaPreview.ticks.length,60);
  assert.deepEqual(result.fpgaPreview.ticks.slice(50,56),[
   10472054,10476054,2397800,2399700,10472496,10474396,
  ]);
  assert.deepEqual(result.fpgaPreview.words.slice(0,2),[
   {address:0,value:9215},{address:1,value:244},
  ]);
  assert.equal(result.fpgaPreview.words.at(-1).address,119);
  assert.equal(result.diagnostics.rfEjection[0].deltaTicks,1417949);
  const {timings}=result;
  assert.equal(timings.FT_eje_on_1,11891);
  assert.equal(timings.FT_eje_on_2,52264.48);
  assert.ok(Math.abs(timings.FT_rf_off_1-11890.55)<1e-9);
  assert.ok(Math.abs(timings.FT_rf_on_1-4801.255)<1e-9);
  assert.equal(timings.veto_on_1,11889);
  assert.equal(timings.veto_off_2,52271.98);
  assert.equal(timings.DT_on_2,timings.FT_eje_on_2+parameters.FT2eje2DT2);
  assert.equal(timings.BN_on_2,timings.FT_eje_on_2+parameters.BNon2);
  assert.equal(timings.MT_eje_off_2,timings.MT_eje_on_2+parameters.MTejeW2);
  const alternateClock=await (await post('calculate',{...request,clockMHz:100})).json();
  assert.equal(alternateClock.clockMHz,100);
  assert.ok(Math.abs(alternateClock.timings.FT_rf_off_1-11890.55)<1e-9);
  assert.notEqual(alternateClock.timings.FT_rf_on_2,timings.FT_rf_on_2);
  assert.equal((await post('calculate',{...request,clockMHz:0})).status,400);
  assert.equal((await post('calculate',{...request,parameters:seed.parameters})).status,400);
  assert.equal((await post('save',request)).status,400);
  assert.equal((await post('stage',{...result,ticks:seed.one_shot_ticks,ip:'127.0.0.1',port:4001,ack:true})).status,400);
  const current=await (await fetch(base+'/api/parameters')).json();
  assert.deepEqual(current.parameters,seed.parameters);
  assert.equal(deviceCalls,0);
 } finally {
  await close(server);
 }
});


test('BN2-veto register conversion wraps offset edges and rounds halfway to even',()=>{
 const parameters={...seed.parameters,toffset:-1.25,extra:[0.0125,0.0175,0.0225,0.0275,2,4]};
 const {fpgaPreview,diagnostics}=previewBN2VetoRegisters(parameters);
 const {slots,ticks}=fpgaPreview;
 assert.equal(ticks[0],15999999);
 assert.equal(ticks[3],15999950); // 1 us edge minus 1.25 us, wrapped once
 assert.equal(ticks[12],15999750); // zero placeholder gets the offset before wrapping
 assert.deepEqual(slots.slice(50),[
  'BN_on_2','BN_off_2','veto_on_1','veto_off_1','veto_on_2','veto_off_2',
  'extra[0]','extra[1]','extra[2]','extra[3]',
 ]);
 assert.deepEqual(ticks.slice(56),[2,4,4,6]); // extra entries bypass offset and wrapping
 assert.equal(diagnostics.rfEjection[0].startTicks,960001);
 assert.equal(diagnostics.rfEjection[0].endTicks,2377950);
});


test('acknowledged FPGA writes preserve their exact parameters through restart',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-persistence-'));
 const settingsFile=join(dir,'settings.json');
 const servers=[];
 let failWrite=false;
 let deviceCalls=0;
 async function start(live){
  const server=createApp({live,settingsFile,transport:async(_,commands)=>{
   deviceCalls++;
   if(failWrite)throw Error('Partial write');
   return commands.map(()=>0);
  }});
  const base=`http://127.0.0.1:${await listen(server)}/api/`;
  servers.push(server);
  const {token}=await (await fetch(base+'session')).json();
  return {
   parameters:async()=>(await (await fetch(base+'parameters')).json()).parameters,
   restore:async()=>(await fetch(base+'parameters?restore=1')).json(),
   post:(route,body)=>fetch(base+route,{
    method:'POST',
    headers:{'Content-Type':'application/json','X-MRTOF-Token':token},
    body:JSON.stringify(body),
   }),
  };
 }
 const source={...seed.parameters,FTrfclk:4.25,FT1DTW:11.5};
 const draft={...source,FTrfclk:5,FT1DTW:12,MTejeW2:258,alignRF:true,vetoR:2,vetoT:4};
 const stage=(server,parameters,ticks=calculate(parameters))=>server.post('stage',{
  ip:'127.0.0.1',port:4001,ack:true,parameters,ticks,
 });
 try{
  const live=await start(true);
  const {MTejeW2,...legacy}=source;
  assert.deepEqual((await (await live.post('calculate',{parameters:legacy})).json()).parameters,source);
  assert.equal((await live.post('calculate',{parameters:draft})).status,200);
  assert.equal((await stage(live,source,calculate(draft))).status,400);
  assert.equal(deviceCalls,0);
  const acknowledged=await stage(live,source);
  assert.equal(acknowledged.status,200);
  assert.match((await acknowledged.json()).message,/saved for restart/);
  assert.deepEqual(JSON.parse(await readFile(settingsFile)).lastSentParameters,source);
  failWrite=true;
  assert.equal((await stage(live,draft)).status,400);
  assert.deepEqual(JSON.parse(await readFile(settingsFile)).parameters,source);
  const restarted=await start(true);
  assert.deepEqual(await restarted.parameters(),source);
  assert.equal(deviceCalls,2);

  const simulation=await start(false);
  assert.equal((await stage(simulation,draft)).status,200);
  assert.deepEqual(await (await start(false)).parameters(),draft);
  assert.deepEqual(await (await start(true)).parameters(),source);
  assert.equal(deviceCalls,2);

  assert.equal((await restarted.post('save',{parameters:draft})).status,200);
  assert.deepEqual(await (await start(true)).parameters(),draft);
  assert.deepEqual(JSON.parse(await readFile(settingsFile)).lastSentParameters,source);
  const edited={...draft,FT1DTW:14};
  await restarted.post('calculate',{parameters:edited});
  assert.equal((await restarted.post('rf-wait',{rf2acc:null})).status,400);
  assert.equal((await restarted.post('rf-wait',{rf2acc:85.5})).status,200);
  assert.deepEqual(await restarted.parameters(),{...edited,rf2acc:85.5});
  assert.deepEqual(await (await start(true)).parameters(),{...draft,rf2acc:85.5});
  assert.deepEqual(JSON.parse(await readFile(settingsFile)).lastSentParameters,source);
  const restore=await (await start(true)).restore();
  assert.deepEqual(restore.parameters,source);
  assert.equal(restore.localRfWait,85.5);
  assert.equal(restore.restoredSent,true);
  assert.ok(restore.lastSentAt>0);
  assert.equal(deviceCalls,2);
 }finally{
  await Promise.all(servers.map(close));
  await rm(dir,{recursive:true});
 }
});

test('KEK readback uses individual binary requests and the installed voltage scale',async()=>{
 const requests=[];
 const crate=net.createServer(socket=>{
  let request=Buffer.alloc(0);
  socket.on('data',chunk=>{
   request=Buffer.concat([request,chunk]);
   if(request.length<4)return;
   requests.push([...request]);
   const channel=request.readUInt16BE(2);
   const raw=request[1]===0x54 ? 300200+channel*1000 : channel===0 ? -312149 : 0;
   const frame=Buffer.alloc(4);
   frame.writeInt32BE(raw);
   socket.write(frame.subarray(0,2));
   setImmediate(()=>socket.end(frame.subarray(2)));
  });
 });
 const cratePort=await listen(crate);
 const liveServer=createApp({live:true});
 const simulationServer=createApp();
 try{
  for(const [server,live] of [[simulationServer,false],[liveServer,true]]){
   const base='http://127.0.0.1:'+await listen(server);
   const {token}=await(await fetch(base+'/api/session')).json();
   const post=(token,progress=false)=>fetch(base+'/api/hv/read',{
    method:'POST',
    headers:{'Content-Type':'application/json','X-MRTOF-Token':token},
    body:JSON.stringify({ip:'127.0.0.1',port:cratePort,progress}),
   });
   assert.equal((await post('invalid')).status,403);
   assert.equal(requests.length,0);
   const response=await post(token);
   assert.equal(response.status,200);
   const result=await response.json();
   if(!live){
    assert.equal(requests.length,0);
    assert.deepEqual(result,{mode:'simulation'});
    continue;
   }
   assert.equal(Object.keys(result.channels).length,16);
   assert.deepEqual(requests,Array.from({length:16},(_,i)=>[
    [0x52,0x56,0,i],
    [0x52,0x54,0,15-i],
   ]).flat());
   assert.equal(result.channels.injOpen.voltageV.toFixed(4),'-1460.0020');
   assert.equal(result.channels.injOpen.temperatureC,42);
   assert.deepEqual(result.channels.spare2,{voltageV:0,temperatureC:27});
   const stream=await post(token,true);
   assert.match(stream.headers.get('content-type'),/application\/x-ndjson/);
   const reader=stream.body.getReader();
   const first=await reader.read();
   assert.equal(first.done,false);
   const decoder=new TextDecoder();
   let streamed=decoder.decode(first.value,{stream:true});
   for(let chunk=await reader.read();!chunk.done;chunk=await reader.read()){
    streamed+=decoder.decode(chunk.value,{stream:true});
   }
   streamed+=decoder.decode();
   const events=streamed.trim().split('\n').map(line=>JSON.parse(line));
   assert.deepEqual(events.slice(0,-1),Object.entries(result.channels).map(([name,reading])=>({name,...reading})));
   assert.deepEqual(events.at(-1),{done:true});

  }
 }finally{
  await Promise.all([close(liveServer),close(simulationServer),close(crate)]);
 }
});

test('KEK temperature history starts at server startup without a voltage page request',async()=>{
 const requests=[];
 const crate=net.createServer(socket=>{
  let frame=Buffer.alloc(0);
  socket.on('data',chunk=>{
   frame=Buffer.concat([frame,chunk]);
   if(frame.length<4)return;
   requests.push([...frame]);
   const response=Buffer.alloc(4);
   response.writeInt32BE(300200+frame[3]*1000);
   socket.end(response);
  });
 });
 const dir=await mkdtemp(join(tmpdir(),'mrtof-temperature-history-'));
 const settingsFile=join(dir,'settings.json');
 const cratePort=await listen(crate);
 await writeFile(settingsFile,JSON.stringify({devicePreferences:{mrtofHvIP:'127.0.0.1',mrtofHvPort:String(cratePort)}}));
 const server=createApp({live:true,logTemperatures:true,settingsFile});
 try{
  const base='http://127.0.0.1:'+await listen(server);
  const {token}=await(await fetch(base+'/api/session')).json();
  const history=async(query='')=>(await fetch(base+'/api/hv/temperatures'+query,{
   headers:{'X-MRTOF-Token':token},
  })).json();
  let result;
  for(let attempt=0;attempt<50;attempt++){
   result=await history();
   if(result.samples.length)break;
   await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.deepEqual(requests,Array.from({length:16},(_,i)=>[0x52,0x54,0,15-i]));
  assert.equal(result.samples.length,1);
  assert.equal(result.samples[0].temperatures.injOpen,42);
  assert.equal(result.samples[0].temperatures.spare2,27);
  const query=new URLSearchParams({target:result.target,offset:result.next});
  assert.deepEqual((await history('?'+query)).samples,[]);
 }finally{
  await Promise.all([close(server),close(crate)]);
  await rm(dir,{recursive:true});
 }
});
