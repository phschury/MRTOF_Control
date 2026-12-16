import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readScanStatus,readScanSettings,readScanRoi,readMcsState, decodeMcsSettings, decodeMcsAcquisitionStatus, prepareMcsAcquisition, readMcsSpectrum, startMcsAcquisition, stopMcsAcquisition} from '../mcs.js';
import {createApp} from '../server.js';
import {compile} from '../protocol.js';
import {enableSpectrumPan, initializeMcsPlot, markerLabelOffsets, MCS_VIEW_REFRESH_MS, spectrumTrace, spectrumCountRange, rateContextRegion, rateTraces, rateHoverValue, rateHistoryCsv} from '../public/mcs-spectrum.js';
import {createMcsMonitor,createMcsRateHistory,MCS_REFRESH_MS} from '../mcs-monitor.js';
import {liveScanDevices} from '../scan-devices.js';
import {readLatestTemperature,readTemperatureWithFallback,readMrtofTemperature} from '../temperature-monitor.js';
import {acquisitionTimingOverrides, memoHeader, predictIonTof} from '../public/acquisition.js';

test('ToF adds one lap only below 10% of the predicted ion’s b after FPGA ejection',()=>{
 // The reference b is 10 µs, the predicted ion's b is 20 µs.
 const predict=ejectionTime=>predictIonTof({massToCharge:100,tagMassToCharge:25,globalMassToCharge:25,
  noLapTime:5,setupLaps:20,ejectionTime,bValue:10,t0:0.5});
 assert.deepEqual(predict(207.505),{laps:11,tof:229.5});
 assert.deepEqual(predict(207.500),{laps:10,tof:209.5});
 assert.deepEqual(predict(207.495),{laps:10,tof:209.5});
});

test('acquisition timings scale PDT and injection close by the ion assigned to each TAG', () => {
 const input={MTinjW:200,MTinjW2:250};
 const settings={globalIon:{massToCharge:25},referenceIon:{massToCharge:100},
  unknownIon:{massToCharge:25},pdtTime:4,injectionCloseTime:15};
 const tags=[{role:'reference',delay:16000},{role:'analyte',delay:8000}];
 assert.deepEqual(acquisitionTimingOverrides(input,settings,tags),{
  overrides:{FT1eje2MTeje:16000,FT2eje2MTeje:8000,FT1eje2DT:8,
   FT1eje2MTinj:-170,FT2eje2DT2:4,FT2eje2MTinj:-235},
  fallback:[],
 });
 assert.deepEqual(acquisitionTimingOverrides(input,{...settings,pdtTime:NaN,injectionCloseTime:NaN},tags),{
  overrides:{FT1eje2MTeje:16000,FT2eje2MTeje:8000},
  fallback:['PDT','Inj. Open'],
 });
});

const legacyHeader={
 tag0Eject:16228.796,tag1Eject:16228.796,cycleUs:120000,
 reference:{flightTime:16236.811,mass:84.911790,relativeTof:7,b:16.2218},
 analyte:{flightTime:16236.811,mass:84.911790,relativeTof:7,b:16.2218},
};

test('MCS writes list-header comments and verifies active settings after starting once', async () => {
 const target={ip:'192.0.2.10',port:6342};
 const input={folder:'h:\\data\\261209\\runs\\',filename:'Rb85@100_1',sweeps:300000000,
  bins:10000,binWidthNs:3.2,offsetUs:6318.144,header:legacyHeader,memo:'Beam tuned\nSecond note'};
 const setup=prepareMcsAcquisition(input);
 assert.equal(setup.listPath,input.folder+input.filename+'.lst');
 assert.equal(setup.firstChannel,987210);
 assert.throws(()=>prepareMcsAcquisition({...input,filename:'bad\r\nstart'}),/Windows filename/);
 assert.throws(()=>prepareMcsAcquisition({...input,memo:'x'.repeat(361)}),/7 header lines/);
 assert.throws(()=>prepareMcsAcquisition({...input,memo:'Café'}),/printable ASCII/);
 assert.equal(memoHeader(' \r\n ').lines.length,0);
 const wrappedMemo='x'.repeat(61)+'\r\n\r\nSecond note';
 const {lines,warning}=memoHeader(wrappedMemo);
 assert.deepEqual(lines,['x'.repeat(60),'x','','Second note']);
 assert.equal(warning,'');
 assert.deepEqual(prepareMcsAcquisition({...input,memo:wrappedMemo}).commentCommands.slice(6,10),
  lines.map((line,index)=>`cmline${index+7}=${line}`));
 assert.equal(memoHeader('x'.repeat(361)).lines.length,7);
 const fullMemo=prepareMcsAcquisition({...input,memo:'x'.repeat(360)}).commentCommands.slice(6);
 assert.equal(fullMemo.length,6);
 assert.ok(fullMemo.every(command=>command.split('=')[1].length===60));
 const requests=[];
 let running=false, mismatch=false, screenshotError=false, shortRead=false;
 let activeFilename;
 let includeTagDimension=true;
 function connect({host,port}){
  assert.deepEqual({host,port},{host:target.ip,port:target.port});
  const socket=new EventEmitter();
  socket.destroy=()=>{};
  socket.write=request=>{
   assert.equal(request.length,4097);
   const cmd=request.toString('ascii').split('\0')[0];
   requests.push(cmd);
   let payload=Buffer.alloc(0);
   if(cmd===':2:0'){
    payload=statusBlock(30, Number(running));
   }else if(cmd===':T:0:'){
    payload=Buffer.alloc(476);
    payload.writeUInt32LE(running?(mismatch?20202:includeTagDimension?20096:20200):16256,0);
    if(running&&!mismatch&&includeTagDimension)payload.writeUInt32LE(10048,36);
    payload.writeUInt32LE(mismatch?6:5,40);
    payload.writeUInt32LE(mismatch?1:5,84);
    payload.writeDoubleLE(mismatch?10:input.sweeps,168);
    payload.writeDoubleLE(mismatch?0:setup.firstChannel,176);
    payload.writeUInt32LE(mismatch?1:2,192);
    payload.writeUInt32LE(mismatch?1:0,196);
    if(!mismatch)payload.write(running && activeFilename !== undefined ? activeFilename : setup.mpaPath,220,'ascii');
    if(running&&shortRead)payload=payload.subarray(0,100);
   }else if(cmd.startsWith(':W:') && screenshotError){
    payload=Buffer.from('Error: screenshot failed');
   }else if(cmd==='halt'){
    running=false;
   }else if(cmd==='start'){
    activeFilename=undefined;
    running=true;
   }
   const header=Buffer.alloc(4);
   header.writeUInt32BE(payload.length);
   socket.emit('data',Buffer.concat([header,payload]));
  };
  queueMicrotask(()=>socket.emit('connect'));
  return socket;
 }
 await startMcsAcquisition(target,setup,{connect,beforeStart:async()=>requests.push('FPGA activated')});
 assert.deepEqual(requests,[
  ':2:0',':T:0:','bitshift=5','range=10000','fstchan='+setup.firstChannel,'swpreset=300000000',
  'prena=5','mpaname='+setup.mpaPath,'savedata=2','autoinc=0',
  'cmline1='+input.folder+input.filename,
  'cmline2=TP:16228.796,16228.796,16228.796',
  'cmline3=R:16236.811,84.911790,T:16236.811,84.911790, P:120000',
  'cmline4=arbraxbxsr: 7.00000, 16.22180, 7.00000, 16.22180, 0.00000',
  'cmline5=Molecule: ','cmline6=noMF','cmline7=Beam tuned','cmline8=Second note',
  'cmline9=','cmline10=','cmline11=','cmline12=',
  ':2:0','FPGA activated','start',':2:0',':T:0:',
 ]);
 includeTagDimension=false;
 const activePath='h:\\data\\261208\\runs\\Previous run';
 for(const [readback,expected] of [
  [activePath+'.mpa',activePath+'-mpant.png'],
  [activePath+'.lst',activePath+'-mpant.png'],
  ['',input.folder+input.filename+'-mpant.png'],
  ['h:\\bad%PATH%\\run.lst',input.folder+input.filename+'-mpant.png'],
 ]){
  requests.length=0;
  activeFilename=readback;
  await startMcsAcquisition(target,setup,{connect,afterStop:async()=>{
   await new Promise(resolve=>setImmediate(resolve));
   requests.push('panel saved');
  }});
  assert.deepEqual(requests.slice(0,7),[
   ':2:0',':T:0:',`:W:  ./screenshot.exe -wt "MPANT - MCS6A"  -o "${expected}"  `,
   'halt',':2:0','panel saved',':T:0:',
  ]);
  assert.equal(requests.filter(cmd=>cmd==='start').length,1);
 }
 screenshotError=true;
 requests.length=0;
 await assert.rejects(startMcsAcquisition(target,setup,{connect,afterStop:()=>assert.fail('Stop failed')}),/Could not save the active acquisition screenshot/);
 assert.equal(requests.length,3);
 assert.ok(!requests.includes('halt'));
 requests.length=0;
 screenshotError=false;
 activeFilename=activePath+'.lst';
 assert.deepEqual(await stopMcsAcquisition(target,undefined,{connect}),{
  stopped:true,screenshotPath:activePath+'-mpant.png',
 });
 assert.deepEqual(requests,[
  ':2:0',':T:0:',`:W:  ./screenshot.exe -wt "MPANT - MCS6A"  -o "${activePath}-mpant.png"  `,'halt',':2:0',
 ]);
 requests.length=0;
 assert.deepEqual(await stopMcsAcquisition(target,undefined,{connect}),{stopped:false});
 assert.deepEqual(requests,[':2:0']);
 requests.length=0;
 running=true;
 activeFilename='';
 assert.deepEqual(await stopMcsAcquisition(target,input,{connect}),{
  stopped:true,screenshotPath:input.folder+input.filename+'-mpant.png',
 });
 requests.length=0;
 mismatch=true;
 const {readbackWarning}=await startMcsAcquisition(target,setup,{
  connect,beforeStart:()=>requests.push('FPGA activated'),
 });
 assert.equal(readbackWarning,[
  'MCS readback does not match the requested acquisition settings.',
  'Histogram bins per TAG (requested 10000, read back 10101)',
  'Bin width (requested 3.2 ns, read back 6.4 ns)',
  'Acquisition delay (requested 6318144 ns, read back 0 ns)',
  'Sweep count (requested 300000000, read back 10)',
  'Sweep preset (requested enabled, read back disabled)',
  'Save mode (requested 2, read back 1)',
  'Auto-increment (requested 0, read back 1)',
  'Output filename (requested "'+setup.mpaPath+'", read back (empty))',
 ].join('\n'));
 assert.deepEqual(requests.slice(-4),['FPGA activated','start',':2:0',':T:0:']);
 assert.ok(!requests.includes('halt'));
 assert.equal(running,true);

 requests.length=0;
 mismatch=false;
 shortRead=true;
 const restarted=await startMcsAcquisition(target,setup,{connect});
 assert.match(restarted.readbackWarning,/Incomplete MCS readback/);
 assert.equal(requests.filter(cmd=>cmd==='halt').length,1);
 assert.ok(requests.indexOf('halt')<requests.indexOf('start'));
 assert.equal(running,true);
});

test('TVread4 H sends interval endpoints and decodes split float replies', async () => {
 const endpoint={ip:'192.0.2.1',port:5001};
 function read(chunks) {
  return readMrtofTemperature(endpoint,1700000000123,1700000030456,{connect(address){
   assert.deepEqual(address,{host:endpoint.ip,port:endpoint.port});
   const socket=new EventEmitter();
   socket.destroy=()=>{};
   socket.write=request=>{
    assert.equal(request.length,17);
    assert.equal(request[0],0x48);
    assert.equal(request.readBigUInt64BE(1),1700000000n);
    assert.equal(request.readBigUInt64BE(9),1700000030n);
    for(const chunk of chunks)socket.emit('data',chunk);
    socket.emit('close');
   };
   queueMicrotask(()=>socket.emit('connect'));
   return socket;
  }});
 }
 const reply=Buffer.alloc(8);
 reply.writeFloatBE(-2.5,0);
 reply.writeFloatBE(0.125,4);
 assert.deepEqual(await read([reply.subarray(0,3),reply.subarray(3)]),
  {temperatureC:-2.5,temperatureSigmaC:0.125});
 await assert.rejects(read([reply.subarray(0,3)]),/Incomplete H reply/);
 reply.writeFloatBE(NaN,0);
 reply.writeFloatBE(NaN,4);
 assert.equal(await read([reply]),null);
});

test('Rate meter retains temperatures and plots missing readings as gaps', async () => {
 let sample=0;
 const intervals=[];
 const monitor=createMcsMonitor({
  live:true,getTarget:()=>({ip:'192.0.2.1',port:6342}),
  reader:async()=>({
   counts:[++sample*30],firstBinTimeNs:0,binWidthNs:1000,numberOfBins:1,
   readAt:new Date(sample*30000).toISOString(),
  }),
  readTemperature:async(start,end)=>{
   intervals.push([start,end]);
   if(sample===3)throw Error('Connection lost');
   return {temperatureC:22+sample/4,temperatureSigmaC:0.125};
  },
 });
 await monitor.poll();
 await monitor.poll();
 await monitor.poll();
 await monitor.poll();
 const state=monitor.snapshot();
 const {points}=state.rate;
 assert.equal(state.error,null);
 assert.deepEqual(intervals,[[30000,60000],[60000,90000],[90000,120000]]);
 assert.deepEqual(points.map(point=>point.rate),[null,1,1,1]);
 assert.deepEqual(points.map(point=>point.temperatureSigmaC),[null,0.125,null,0.125]);
 const {traces,leftTitle}=rateTraces(points,'temperature');
 assert.equal(leftTitle,'Temperature [°C]');
 assert.deepEqual(traces[0].y,[null,22.5,null,23]);
 assert.equal(traces[0].connectgaps,false);
});

function settingsBlock(bins = 4, start = 1250) {
 const payload = Buffer.alloc(988);
 payload.writeInt32LE(bins, 0);
 payload.writeUInt32LE(3, 40);
 payload.writeDoubleLE(start, 176);
 return payload;
}

function statusBlock(runtimeSeconds=30, started=1) {
 const payload=Buffer.alloc(56);
 payload.writeUInt32BE(18182,0);
 payload.writeDoubleBE(runtimeSeconds,4);
 payload.writeDoubleBE(started,44);
 return payload;
}

test('MCS settings and TAG spectra match the pi-steerer wire formats', async () => {
 const counts = [0, 12, 256, 70000];
 const taggedMap=settingsBlock(20096);
 taggedMap.writeInt32LE(10048,36);
 assert.equal(decodeMcsSettings(taggedMap).numberOfBins,10048);
 assert.deepEqual(decodeMcsSettings(settingsBlock()), {numberOfBins: 4, binWidthNs: 0.8, fstchan:1250, acquisitionDelayNs:8000, firstBinTimeNs: 8000});
 assert.throws(() => decodeMcsSettings(Buffer.alloc(20)), /Incomplete/);
 assert.throws(() => decodeMcsSettings(settingsBlock(-1)), /Invalid/);
 assert.deepEqual(decodeMcsSettings(settingsBlock(4, -1250).subarray(0,184)), {numberOfBins: 4, binWidthNs: 0.8, fstchan:-1250, acquisitionDelayNs:-8000, firstBinTimeNs: -8000});
 assert.equal(decodeMcsSettings(settingsBlock(1_000_001)).numberOfBins, 1_000_001);
 assert.throws(() => decodeMcsSettings(settingsBlock(4, NaN)), /Invalid MCS time-of-flight/);
 const commands = [];
 const connect = ({host, port}) => {
  assert.equal(host, '127.0.0.1');
  assert.equal(port, 6342);
  const socket = new EventEmitter();
  socket.destroy = () => {};
  socket.write = request => {
   assert.equal(request.length, 4097);
   const command = request.subarray(0, request.indexOf(0)).toString('ascii');
   assert(request.subarray(command.length).every(byte => byte === 0));
   commands.push(command);
   let payload = command === ':2:0' ? statusBlock() : settingsBlock(5);
   if (command.startsWith(':D:')) {
    const offset = command.startsWith(':D:0:1:') ? 4 : 0;
    payload = Buffer.alloc(counts.length * 4 + offset);
    if (offset) payload.writeUInt32LE(0xdeadbeef, 0);
    counts.forEach((value, i) => payload.writeUInt32LE(value, offset + i * 4));
   }
   const header = Buffer.alloc(4);
   header.writeUInt32BE(payload.length);
   const frame = Buffer.concat([header, payload]);
   // Deliberately split inside the length header and the binary payload.
   socket.emit('data', frame.subarray(0, 2));
   socket.emit('data', frame.subarray(2, 7));
   socket.emit('data', frame.subarray(7));
   socket.emit('end');
  };
  queueMicrotask(() => socket.emit('connect'));
  return socket;
 };
 const result = await readMcsSpectrum({ip: '127.0.0.1', port: 6342}, 1, {connect});
 assert.deepEqual(commands, [':T:0:', ':2:0', ':D:0:1:0:4', ':2:0']);
 assert.equal(result.runtimeMs,30000);
 assert.deepEqual(result.counts, counts);
 assert.equal(result.channel, 1);
 assert.deepEqual(spectrumTrace(result).x, [8, 8.0008, 8.0016, 8.0024]);
 const tag0 = await readMcsSpectrum({ip: '127.0.0.1', port: 6342}, 0, {connect});
 assert.deepEqual(commands, [':T:0:', ':2:0', ':D:0:1:0:4', ':2:0', ':T:0:', ':2:0', ':D:0:0:0:4', ':2:0']);
 assert.deepEqual(tag0.counts, counts);
 assert.equal(tag0.channel, 0);
});

test('MCS rejects truncated data instead of drawing a partial spectrum', async () => {
 const connect = () => {
  const socket = new EventEmitter();
  socket.destroy = () => {};
  socket.write = () => {
   socket.emit('data', Buffer.from([0,0,0,200,1]));
   socket.emit('end');
  };
  queueMicrotask(() => socket.emit('connect'));
  return socket;
 };
 await assert.rejects(readMcsSpectrum({ip:'127.0.0.1',port:6342}, 0, {connect}), /complete response/);
});

test('MCS route uses saved settings, needs a token, and is isolated in simulation', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'mrtof-mcs-'));
 const settingsFile = join(dir, 'settings.json');
 const calls = [];
 const mcsReader = async (target, channel) => {
  calls.push({target, channel});
  return {channel, counts:[3,4], firstBinTimeNs:0, binWidthNs:0.1, numberOfBins:2, limit:3, readAt:'2026-12-08T00:00:00Z'};
 };
 async function request(server, url, token, body) {
  const response = {};
  const req={method:body===undefined?'GET':'POST',url,headers:{host:'localhost','x-mrtof-token':token,'content-type':'application/json'},async *[Symbol.asyncIterator](){yield JSON.stringify(body);}};
  await server.listeners('request')[0](req, {
   writeHead(status, headers) { Object.assign(response, {status, headers}); },
   end(body) { response.body = body; },
  });
  return response;
 }
 try {
  const empty = createApp({live:true,settingsFile,mcsReader});
  const {token: emptyToken} = JSON.parse((await request(empty,'/api/session')).body);
  assert.equal(JSON.parse((await request(empty,'/api/mcs/spectrum',emptyToken)).body).mode,'unconfigured');
  await writeFile(settingsFile, JSON.stringify({devicePreferences:{mcsIP:'192.0.2.100',mcsPort:''}}));
  const simulation = createApp({live:false,settingsFile,mcsReader});
  const {token: simulationToken} = JSON.parse((await request(simulation,'/api/session')).body);
  assert.equal(JSON.parse((await request(simulation,'/api/mcs/spectrum',simulationToken)).body).mode, 'simulation');
  assert.deepEqual(calls, []);
  const starts=[];
  const stops=[];
  const fpgaCommands=[];
  const registers=new Map();
  let corruptReadback=false;
  const live = createApp({live:true,settingsFile,mcsReader,
   transport:async (target,commands)=>{
    assert.deepEqual(target,{ip:'192.0.2.101',port:4001});
    fpgaCommands.push(...commands);
    return commands.map(command=>{
     const address=parseInt(command.slice(1,3),16);
     if(command.startsWith('W'))registers.set(address,parseInt(command.slice(3,7),16));
     return corruptReadback&&command.startsWith('R') ? registers.get(address)^1 : registers.get(address);
    });
   },
   mcsStarter:async (target,setup,{beforeStart})=>{
    await beforeStart?.();
    starts.push({target,setup});
    if(starts.length===1)return {readbackWarning:"Settings unavailable"};
   },
   mcsStopper:async (target,fallback)=>{
    stops.push({target,fallback});
    return {stopped:true,screenshotPath:'h:\\data\\old.png'};
   }});
  const {token} = JSON.parse((await request(live,'/api/session')).body);
  const setup={folder:'h:\\data\\261209\\runs\\',filename:'Rb85@100_1',sweeps:300000000,
   bins:20000,binWidthNs:6.4,offsetUs:6318.144,header:legacyHeader,memo:''};
  assert.equal((await request(simulation,'/api/mcs/start',simulationToken,{exec:true,setup})).status,409);
  assert.equal((await request(live,'/api/mcs/start',undefined,{exec:true,setup})).status,403);
  assert.equal((await request(live,'/api/mcs/start',token,{exec:false,setup})).status,400);
  assert.equal(starts.length,0);
  const started=await request(live,'/api/mcs/start',token,{exec:true,setup});
  assert.equal(started.status,200);
  assert.equal(JSON.parse(started.body).listPath,setup.folder+setup.filename+'.lst');
  assert.equal(JSON.parse(started.body).readbackWarning,'Settings unavailable');
  assert.deepEqual(starts,[{target:{ip:'192.0.2.100',port:6342},setup:prepareMcsAcquisition(setup)}]);
  const {parameters}=JSON.parse((await request(live,'/seed.json')).body);
  const timing={ip:'192.0.2.101',port:4001,parameters:{
   ...parameters,alignRF:true,FT1eje2MTeje:parameters.FT2eje2MTeje,FT2eje2MTeje:parameters.FT1eje2MTeje,
  }};
  const preview=JSON.parse((await request(live,'/api/timing-preview',token,{parameters:timing.parameters})).body);
  const headerPreview=await request(live,'/api/mcs/header-preview',token,{setup,timing});
  assert.equal(headerPreview.status,200);
  const {commentCommands}=JSON.parse(headerPreview.body);
  const delays=[timing.parameters.FT1eje2MTeje,timing.parameters.FT2eje2MTeje];
  assert.equal(commentCommands[1],'cmline2=TP:'+[
   ...delays,Math.min(...delays),
  ].map(delay=>delay.toFixed(3)).join(','));
  assert.match(commentCommands[2],new RegExp(' P:'+timing.parameters.M_Period+'$'));
  assert.deepEqual(fpgaCommands,[]);
  assert.equal(starts.length,1);
  const updates=[];
  const stream=Object.assign(new EventEmitter(),{writeHead(){},write(text){
   if(text.startsWith('event: control'))updates.push(JSON.parse(text.split('data: ')[1]));
  }});
  await live.listeners('request')[0]({url:'/api/acquisition/events?controls=1',method:'GET',headers:{host:'localhost'}},stream);
  const startedWithRun=await request(live,'/api/mcs/start',token,{exec:true,setup:{...setup,run:1},timing});
  assert.equal(startedWithRun.status,200);
  assert.deepEqual(JSON.parse(startedWithRun.body),{listPath:setup.folder+setup.filename+'.lst',nextRun:2});
  const timingUpdate=updates.find(change=>change.key==='timing');
  assert.equal(timingUpdate.origin,undefined);
  assert.equal(timingUpdate.value.acquisitionRead.ip,timing.ip);
  assert.deepEqual(timingUpdate.value.ticks,preview.ticks);
  assert.deepEqual(timingUpdate.value.parameters,timing.parameters);
  assert.deepEqual(starts[1].setup.commentCommands,commentCommands);
  const sessionTimes=async()=>JSON.parse((await request(live,'/api/session')).body).mcsEjectionTimes;
  const expectedTimes=[(preview.ticks[34]-preview.ticks[28])/200,(preview.ticks[44]-preview.ticks[38])/200];
  assert.deepEqual(await sessionTimes(),expectedTimes);
  assert.deepEqual([...registers],compile(preview).map(({address,value})=>[address,value]));
  assert.equal(fpgaCommands.filter(command=>command==='Z00\r\n').length,1);
  assert.equal(starts.length,2);
  fpgaCommands.length=0;
  corruptReadback=true;
  const rejected=await request(live,'/api/mcs/start',token,{exec:true,setup:{...setup,run:2},timing});
  assert.equal(rejected.status,502);
  assert.match(JSON.parse(rejected.body).error,/FPGA readback differs/);
  assert.deepEqual(await sessionTimes(),expectedTimes);
  assert.equal(updates.filter(change=>change.key==='timing').length,1);
  stream.emit('close');
  assert.equal(JSON.parse(rejected.body).nextRun,3);
  const restarted=createApp({settingsFile});
  assert.equal(JSON.parse((await request(restarted,'/api/session')).body).acquisitionDefaults.run,3);
  assert.equal(fpgaCommands.includes('Z00\r\n'),false);
  assert.equal(starts.length,2);
  const fallback={folder:setup.folder,filename:setup.filename};
  assert.equal((await request(simulation,'/api/mcs/stop',simulationToken,{fallback})).status,409);
  assert.equal((await request(live,'/api/mcs/stop',undefined,{fallback})).status,403);
  assert.deepEqual(stops,[]);
  const stopped=await request(live,'/api/mcs/stop',token,{fallback});
  assert.equal(stopped.status,200);
  assert.deepEqual(JSON.parse(stopped.body),{stopped:true,screenshotPath:'h:\\data\\old.png'});
  assert.deepEqual(stops,[{target:{ip:'192.0.2.100',port:6342},fallback}]);
  assert.equal((await request(live,'/api/mcs/spectrum')).status,403);
  assert.equal((await request(live,'/api/mcs/spectrum',token,{channel:4})).status,400);
  assert.deepEqual(calls, []);
  await request(live,'/api/mcs/spectrum',token);
  assert.deepEqual(calls, [],'GET must not contact hardware');
  const selected=await request(live,'/api/mcs/spectrum',token,{channel:1});
  assert.equal(selected.status,200);
  await new Promise(resolve=>setImmediate(resolve));
  const results=await Promise.all([request(live,'/api/mcs/spectrum',token),request(live,'/api/mcs/spectrum',token)]);
  assert.deepEqual(JSON.parse(results[0].body).spectrum.counts,[3,4]);
  assert.deepEqual(calls,[{target:{ip:'192.0.2.100',port:6342},channel:1}]);
  assert.equal(JSON.parse(results[1].body).channel,1);
  const page = (await request(live,'/')).body.toString();
  const acquisitionControls=['stopAcquisition','acquisitionExec','startAcquisition']
   .map(id=>page.indexOf('id="'+id+'"'));
  assert(acquisitionControls[0]>=0 && acquisitionControls[0]<acquisitionControls[1] &&
   acquisitionControls[1]<acquisitionControls[2]);
  assert(page.indexOf('id="mcsSpectrumPlot"') < page.indexOf('<nav class="system-tabs"'));
  const header=page.match(/<header class="system-header">([\s\S]*?)<\/header>/)[1];
  assert.match(header,/id="mcsSpectrumPlot"/);
  const spectrumPopup=await request(live,'/spectrum.html');
  assert.equal(spectrumPopup.status,200);
  assert.match(spectrumPopup.body.toString(),/id="mcsSpectrumPlot"/);
  assert.match(header,/id="mcsRatePlot"/);
  assert.match(header,/>Rate meter<\/h3>\s*<p id="mcsLatestRateRead"/);
  assert.match(header,/id="mcsDetachRatePlot"[^>]*data-rate-region="plot"[^>]*>Detach plot<\/button>/);
  assert.match(header,/id="mcsClearHistory"[^>]*>Clear history<\/button>/);
  const detached=await request(live,'/rate-meter.html');
  assert.equal(detached.status,200);
  const detachedPage=detached.body.toString();
  assert.match(detachedPage,/id="mcsRatePlot"/);
  assert.match(detachedPage,/id="mcsLatestRateRead"[\s\S]*id="mcsRatePlot"/);
  assert.doesNotMatch(detachedPage,/id="mcsSpectrumPlot"|id="mcsDetachRatePlot"|system-tabs/);
  const rateActions=html=>[...html.matchAll(/<button[^>]+data-rate-region[^>]*>[^<]+<\/button>/g)]
   .map(match=>match[0]).filter(button=>!button.includes('mcsDetachRatePlot'));
  assert.deepEqual(rateActions(detachedPage),rateActions(header));
  assert.match(header,/<nav class="system-tabs"/);
  const content=page.match(/<div id="systemContent"[^>]*>([\s\S]*?)<\/div><\/main>/)[1];
  const allPages=[...page.matchAll(/data-page="([^"]+)"/g)].map(match=>match[1]);
  assert.deepEqual([...content.matchAll(/data-page="([^"]+)"/g)].map(match=>match[1]),allPages);
  assert(!/data-page=/.test(header));
  const css=(await request(live,'/style.css')).body.toString();
  assert.match(css,/\.system-content\s*\{[^}]*min-height:\s*0;[^}]*overflow:\s*auto;/);
  assert.match(css,/\.system-header\s*\{[^}]*flex:\s*0 0 auto;/);

  assert.match(page, /<script type="module" src="\/mcs-spectrum.js"><\/script>/);
  assert.equal((await request(live,'/mcs-spectrum.js')).status,200);
  assert.doesNotMatch(page,/id="mcs(?:FirstBin|LastBin|ApplyRange)"/);
  assert.match(page,/id="mcsReadNow"/);
  assert.match(page,/id="mcsRatePlot"/);
  assert.match(page,/id="mcsSpectrumStatus" class="mcs-hidden-status"/);
  assert.match(page,/id="mcsRateStatus" class="mcs-hidden-status"/);
 } finally { await rm(dir,{recursive:true,force:true}); }
});

test('nearby marker labels stagger vertically and return to center when zoomed apart',()=>{
 const markers=[
  {tof:100,label:'<sup>85</sup>Rb<sup>+</sup>@1035 laps'},
  {tof:102,label:'<sup>86</sup>Rb<sup>+</sup>@1029 laps'},
  {tof:180,label:'<sup>87</sup>Rb<sup>+</sup>@1023 laps'},
 ];
 assert.deepEqual(markerLabelOffsets(markers,[90,190],800,400),[12,-12,0]);
 assert.deepEqual(markerLabelOffsets(markers,[95,105],800,400),[0,0,0]);
});

test('detached spectrum Show uses the selected role independently of Analyze and keeps markers independently', async () => {
 const nubase=await readFile(new URL('../public/nubase_4.mas20.txt',import.meta.url),'utf8');
 let deleteMarker,capturedPointer;
 const plotEvents=new Map();
 const plot={
  addEventListener:(event,listener)=>{plotEvents.set(event,listener);},
  ownerDocument:{addEventListener(){}},
  _fullLayout:{yaxis:{_length:300}},
  setPointerCapture(id){capturedPointer=id;},
  hasPointerCapture(id){return capturedPointer===id;},
  releasePointerCapture(){capturedPointer=undefined;},
  focus(){},
 };
 const button={},output={};
 const ionMarkerMenu={
  hidden:true,style:{},offsetWidth:100,offsetHeight:30,
  parentElement:{getBoundingClientRect:()=>({left:0,top:0,width:600,height:400})},
  querySelector:()=>({focus(){},addEventListener:(_event,listener)=>{deleteMarker=listener;}}),
 };
 let toggleRole,submit,channel=1,version=0,globalReference={};
 let setup={tag0Role:'reference',laps:125,unknownNuclide:'Cs133',unknownCharge:1};
 const ionForm={
  elements:{ionRole:{addEventListener:(_,handler)=>{toggleRole=handler;}},ion:{value:'2C12:O16++'},makeRoi:{},roiWidth:{value:'0'}},
  querySelector:tag=>tag==='button'?button:output,
  addEventListener:(_event,listener)=>{submit=listener;},
 };
 let requestedRoi,mcsEjectionTimes=[16791,2545];
 const fetcher=async (url,options)=>{
  if(options?.method==='POST')requestedRoi=JSON.parse(options.body).rateRoi;
  if(url==='/nubase_4.mas20.txt')return {ok:true,text:async()=>nubase};
  const data=url==='/api/session'?{
   token:'test',acquisitionDefaults:setup,
   mcsEjectionTimes,
   timingReference:{...globalReference,referenceTime:16231.5156,referenceLaps:1000,bValue:16.216493,noLapTime:15.6226},
  }:{
   version:++version,mode:'live',channel,
   spectrum:{channel,firstBinTimeNs:2548000,binWidthNs:2000,numberOfBins:2,counts:[1,2]},
  };
  return {ok:true,json:async()=>data};
 };
 const {refresh}=initializeMcsPlot({plot,status:{},ionForm,ionMarkerMenu,detachedSpectrum:true,fetcher,schedule(){},
  plotly:{react:async(element,_traces,layout)=>{element.layout=layout;}}});
 await new Promise(resolve=>setImmediate(resolve));
 ionForm.elements.ion.value='2C12:O16++++';
 await submit({preventDefault(){}});
 assert.match(output.textContent,/charge state/);
 ionForm.elements.ion.value='2C12:O16++';
 globalReference={ion:'Cs133',charge:0};
 await submit({preventDefault(){}});
 assert.match(output.textContent,/Global Reference Timings .*Cs133.*Received 0/);
 globalReference={};
 ionForm.elements.ion.value='Rb85';
 await submit({preventDefault(){}});
 assert.match(output.textContent,/1035 laps · TAG0/);
 assert.equal(channel,1);
 toggleRole();
 assert.equal(ionForm.elements.ionRole.textContent,'Analyte');
 ionForm.elements.ion.value='2C12:O16++';
 setup.unknownCharge='1';
 await submit({preventDefault(){}});
 assert.match(output.textContent,/Acquisition unknown ion for tag 1 .*Cs133.*Received "1" as text/);
 setup.unknownCharge=1;
 const makeRoi=()=>submit({preventDefault(){},submitter:ionForm.elements.makeRoi});
 await makeRoi();
 assert.match(output.textContent,/positive ROI width/);
 assert.equal(requestedRoi,undefined);
 ionForm.elements.roiWidth.value='62.5';
 await makeRoi();
 const [marker]=plot.layout.shapes;
 const [label]=plot.layout.annotations;
 assert.equal(label.text,'<sup>12</sup>C<sub>2</sub><sup>16</sup>O<sup>2+</sup>@323 laps');
 assert.equal(label.x,marker.x0);
 assert.equal(label.y,0.5);
 assert.equal(label.xanchor,'center');
 assert.equal(label.yanchor,'middle');
 assert.equal(label.bgcolor,'#fff');
 assert.equal(marker.x0,marker.x1);
 assert.ok(Math.abs(marker.x0-2549.568833)<1e-6);
 assert.match(output.textContent,/323 laps/);
 assert.equal(requestedRoi.name,'2C12:O16++');
 assert.equal(requestedRoi.action,'add');
 assert.equal(requestedRoi.tag,1);
 assert.equal(requestedRoi.role,'analyte');
 assert.deepEqual(requestedRoi.range,[marker.x0-0.03125,marker.x0+0.03125]);
 assert.match(output.textContent,/ROI added/);
 await new Promise(resolve=>setImmediate(resolve)); // Finish the post-control refresh before switching TAGs.
 await submit({preventDefault(){}});
 assert.deepEqual(plot.layout.shapes,[marker]);
 assert.deepEqual(plot.layout.annotations,[label]);
 globalReference={ion:'Rb85',charge:1};
 await refresh();
 assert.deepEqual(plot.layout.shapes,[marker]);
 channel=0;
 await refresh();
 assert.deepEqual(plot.layout.shapes,[marker]);
 toggleRole();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(ionForm.elements.ionRole.textContent,'Reference');
 assert.equal(plot.layout.shapes.length,1);
 assert.equal(output.textContent,'');
 setup={...setup,laps:1035,unknownNuclide:'Rb85',unknownCharge:1,unknownPosition:0.5};
 ionForm.elements.ion.value='Rb85';
 await submit({preventDefault(){}});
 assert.match(output.textContent,/1035 laps/);
 assert.equal(plot.layout.annotations[0].text,'<sup>85</sup>Rb<sup>+</sup>@1035 laps');
 assert.ok(Math.abs(plot.layout.shapes[0].x0-16799.092855)<1e-6);
 channel=1;
 toggleRole();
 await refresh();
 assert.deepEqual(plot.layout.shapes,[marker]);
 await submit({preventDefault(){}});
 assert.equal(plot.layout.shapes.length,2);
 ionForm.elements.ion.value='o16;2c12++';
 await submit({preventDefault(){}});
 assert.equal(plot.layout.shapes.length,2);
 assert.equal(plot.layout.annotations.length,2);
 let transform=null;
 const annotationElement={
  dataset:{index:'1'},
  getBoundingClientRect:()=>({height:20}),
  getAttribute:()=>transform,
  setAttribute:(_name,value)=>{transform=value;},
  removeAttribute:()=>{transform=null;},
 };
 const pointer={target:{closest:()=>annotationElement},button:0,pointerId:1,clientY:160,
  preventDefault(){},stopImmediatePropagation(){}};
 plotEvents.get('pointerdown')(pointer);
 plotEvents.get('pointermove')({...pointer,clientY:85});
 assert.match(transform,/translate\(0,-75\)/);
 await plotEvents.get('pointerup')({...pointer,clientY:85});
 const secondLabel=plot.layout.annotations[1];
 assert.equal(secondLabel.y,0.75);
 assert.equal(secondLabel.yshift,0);
 assert.equal(secondLabel.x,plot.layout.shapes[1].x0);
 assert.equal(transform,null);
 plotEvents.get('contextmenu')({target:{closest:()=>({dataset:{index:'0'}})},clientX:100,clientY:100,
  preventDefault(){},stopImmediatePropagation(){}});
 assert.equal(ionMarkerMenu.hidden,false);
 await deleteMarker();
 assert.equal(ionMarkerMenu.hidden,true);
 assert.equal(plot.layout.shapes.length,1);
 assert.deepEqual(plot.layout.annotations,[secondLabel]);
 await refresh();
 assert.deepEqual(plot.layout.annotations,[secondLabel]);
 toggleRole();
 mcsEjectionTimes=[16791,14846];
 setup={...setup,tag0Role:'analyte',referenceNuclide:'Cs133',referenceCharge:2,referencePosition:0.7};
 ionForm.elements.ion.value='Rb85';
 await submit({preventDefault(){}});
 assert.equal(plot.layout.shapes.length,1);
 assert.match(output.textContent,/915 laps/);
 assert.ok(Math.abs(plot.layout.shapes[0].x0-14853.032854)<1e-6);
 assert.equal(plot.layout.annotations[0].y,0.75);
 channel=0;
 toggleRole();
 await refresh();
 await submit({preventDefault(){}});
 assert.match(output.textContent,/1035 laps/);
 assert.ok(Math.abs(plot.layout.shapes[0].x0-16799.092855)<1e-6);
 mcsEjectionTimes=[16807.215,14846];
 await submit({preventDefault(){}});
 assert.match(output.textContent,/1036 laps/);
 assert.ok(Math.abs(plot.layout.shapes[0].x0-16815.309348)<1e-6);
 mcsEjectionTimes=null;
 await submit({preventDefault(){}});
 assert.match(output.textContent,/1035 laps · Data Acquisition analyte ejection time/);
 channel=1;
 toggleRole();
 await refresh();
 await submit({preventDefault(){}});
 assert.match(output.textContent,/915 laps · Data Acquisition reference ejection time/);
 toggleRole();
 mcsEjectionTimes=[16807.215,0];
 setup.tag0Role='reference';
 await submit({preventDefault(){}});
 assert.match(output.textContent,/1035 laps · Data Acquisition analyte ejection time/);
 await makeRoi();
 assert.match(output.textContent,/ROI added .*Data Acquisition analyte/);
 assert.equal(requestedRoi.range[0],plot.layout.shapes[0].x0-.03125);
});

test('ToF point mode shows independent bin errors and scales to visible error bars',()=>{
 for(const channel of [0,1]){
  const spectrum={channel,counts:[100,0,null,4,9],firstBinTimeNs:0,binWidthNs:1000};
  const line=spectrumTrace(spectrum),points=spectrumTrace(spectrum,'markers');
  assert.equal(line.mode,'lines');
  assert.equal(line.line.shape,'hv');
  assert.equal(points.mode,'markers');
  assert.equal(points.line,undefined);
  assert.equal(points.marker.color,line.line.color);
  assert.deepEqual(points.error_y.array,[10,0,null,2,3]);
  assert.deepEqual(points.x,line.x);
  assert.deepEqual(points.y,line.y);
  assert.deepEqual(spectrumCountRange(points,[.5,4],'linear'),[0,1.2*12]);
  assert.equal(spectrumCountRange(points,[.5,3],'log')[1],Math.log10(1.2*6));
 }
});

test('TOF count limits follow visible histogram steps on both scales',()=>{
 const trace={x:[1,2,3,4,5],y:[100,10,5,null,200]};
 assert.deepEqual(spectrumCountRange(trace,null,'linear'),[0,240]);
 assert.deepEqual(spectrumCountRange(trace,[2,4],'linear'),[0,12]);
 assert.deepEqual(spectrumCountRange(trace,[2.5,4],'log'),[Math.log10(0.8),Math.log10(12)]);
 assert.deepEqual(spectrumCountRange(trace,[4,4.5],'log'),[Math.log10(0.8),Math.log10(1.2)]);
 assert.deepEqual(spectrumCountRange({x:[1],y:[0]},null,'linear'),[0,1.2]);
});

test('browser refreshes cached state, preserves spectrum zoom and labels stale data', async () => {
 let interval, poll, fail=false, simulation=false, version=0, binWidthNs=0.8;
 const plot={},status={},selector={value:'0',addEventListener(){}};
 const figures=[],calls=[];
 const ready=()=>new Promise(resolve=>setImmediate(resolve));
 const fetcher=async url=>{
  calls.push(url);
  if(url==='/api/session')return {ok:true,json:async()=>({token:'test'})};
  return {ok:true,json:async()=>({mode:simulation?'simulation':'live',version:++version,channel:0,range:null,
   target:{ip:'192.0.2.1',port:6342},error:fail?'Timeout':null,
   spectrum:simulation?null:{channel:0,counts:[1,2],firstBinTimeNs:10,binWidthNs,numberOfBins:2,limit:3,readAt:'2026-12-08T00:00:00Z'},
   rate:{revision:0,points:[],message:'Waiting'}})};
 };
 initializeMcsPlot({plot,status,selector,fetcher,plotly:{react:async(element,traces,layout)=>{element.data=traces;figures.push({traces,layout});}},schedule(fn,ms){poll=fn;interval=ms;}});
 await ready();
 assert.equal(interval,MCS_VIEW_REFRESH_MS);
 assert.deepEqual(figures.at(-1).traces[0].y,[1,2]);
 assert.equal(figures.at(-1).layout.yaxis.title.text,'Counts / 0.8 ns');
 assert.equal(figures.at(-1).layout.yaxis.fixedrange,true);
 assert.equal(figures.at(-1).layout.yaxis.autorange,false);
 assert.deepEqual(figures.at(-1).layout.yaxis.range,[0,2.4]);
 const revision=figures.at(-1).layout.uirevision;
 await poll();
 assert.equal(figures.at(-1).layout.uirevision,revision);
 binWidthNs=1.6;await poll();
 assert.equal(figures.at(-1).layout.yaxis.title.text,'Counts / 1.6 ns');
 fail=true;await poll();
 assert.match(status.textContent,/stale/);
 assert.deepEqual(plot.data[0].y,[1,2]);
 simulation=true;await poll();
 assert.match(status.textContent,/Simulation mode/);
 assert.deepEqual(plot.data,[]);
 assert.equal(calls.at(-1),'/api/mcs/spectrum');
});

test('MCS acquisition indicator shows running, stopped, and unavailable status', async () => {
 const acquisitionStatus={dataset:{}}, acquisitionTime={};
 let acquisition={running:true,runtimeMs:3600000};
 const {refresh}=initializeMcsPlot({
  plot:{},status:{},selector:{addEventListener(){}},acquisitionStatus,acquisitionTime,
  plotly:{react:async()=>{}},schedule(){},
  fetcher:async url=>({ok:true,json:async()=>url==='/api/session'
   ? {token:'test'} : {version:1,channel:0,acquisition}}),
 });
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(acquisitionStatus.dataset.state,'running');
 assert.equal(acquisitionTime.textContent,'Running for 3600 s');
 acquisition={running:false,runtimeMs:5400123};
 await refresh();
 assert.equal(acquisitionStatus.dataset.state,'stopped');
 assert.equal(acquisitionTime.textContent,'Ran for 1.50 h');
 acquisition=null;
 await refresh();
 assert.equal(acquisitionStatus.dataset.state,'unknown');
 assert.equal(acquisitionTime.textContent,'Acquisition status unavailable');
});

function rangeMock(replyForCommand, replyForStatus=()=>statusBlock()) {
 const commands = [];
 const connect = () => {
  const socket = new EventEmitter();
  socket.destroy = () => {};
  socket.write = request => {
   const command = request.subarray(0, request.indexOf(0)).toString('ascii');
   commands.push(command);
   const payload = command === ':2:0' ? replyForStatus() : replyForCommand(command);
   const header = Buffer.alloc(4);
   header.writeUInt32BE(payload.length);
   socket.emit('data', Buffer.concat([header, payload]));
   socket.emit('end');
  };
  queueMicrotask(() => socket.emit('connect'));
  return socket;
 };
 return {commands, connect};
}

function encodeCounts(values, extraWord = false, bigEndian = false) {
 const offset = extraWord ? 4 : 0;
 const payload = Buffer.alloc(values.length * 4 + offset);
 if (extraWord) payload.writeUInt32LE(0xdeadbeef);
 values.forEach((value, i) => payload[bigEndian ? 'writeUInt32BE' : 'writeUInt32LE'](value, offset + i * 4));
 return payload;
}

test('MCS stitches sequential 1000-bin segments and skips the final bin (actual 20096-bin case)', async () => {
 for (const channel of [0,1]) {
  const limit=20096;
  const mock=rangeMock(command => {
   if(command === ':T:0:') return settingsBlock(limit);
   const [,,,tag,firstString,widthString]=command.split(':');
   const first=Number(firstString),width=Number(widthString);
   assert.equal(Number(tag),channel);
   assert(width<=1000 && first+width<limit);
   return encodeCounts(Array.from({length:width},(_,i)=>first+i+1), (first/1000)%2===1);
  });
  const result=await readMcsSpectrum({ip:'127.0.0.1',port:6342},channel,mock);
  assert.deepEqual(result.counts,Array.from({length:20095},(_,i)=>i+1));
  assert.equal(result.limit,20096);
  assert.equal(result.numberOfBins,20095);
  assert.equal(result.firstBinTimeNs,8000);
  assert.equal(result.acquisitionDelayNs,8000);
  assert.equal(result.fstchan,1250);
  assert.equal(result.firstBin,0);
  assert.equal(result.lastBinExclusive,20095);
  assert.deepEqual(mock.commands,[':T:0:',':2:0',...Array.from({length:20},(_,i)=>`:D:0:${channel}:${1000*i}:1000`),`:D:0:${channel}:20000:95`,':2:0']);
 }
});

test('MCS omits exactly one bin even for a multiple of 1000 or a one-bin remainder', async () => {
 for(const [limit,commands] of [[1000,[':D:0:0:0:999']],[2000,[':D:0:0:0:1000',':D:0:0:1000:999']],[1001,[':D:0:0:0:1000']],[1,[]]]) {
  const mock=rangeMock(command=>command === ':T:0:'?settingsBlock(limit):encodeCounts(Array(Number(command.split(':').at(-1))).fill(7)));
  const result=await readMcsSpectrum({ip:'127.0.0.1',port:6342},0,mock);
  assert.equal(result.counts.length,limit-1);
  assert.deepEqual(mock.commands,[':T:0:',':2:0',...commands,':2:0']);
 }
});

test('MCS retains all valid segments and leaves gaps for malformed or failed replies', async () => {
 const limit=20096;
 const mock=rangeMock(command=>{
  if(command === ':T:0:')return settingsBlock(limit);
  const first=Number(command.split(':').at(-2)),width=Number(command.split(':').at(-1));
  if(first===10000)return Buffer.alloc(196);
  if(first===12000)return Buffer.from([1,2,3]);
  return encodeCounts(Array.from({length:width},(_,i)=>first+i),true);
 });
 const result=await readMcsSpectrum({ip:'127.0.0.1',port:6342},1,mock);
 assert.equal(result.numberOfBins,20095);
 assert.equal(result.receivedBins,18095);
 assert.deepEqual(result.counts.slice(9998,10002),[9998,9999,null,null]);
 assert(result.counts.slice(10000,11000).every(value=>value===null));
 assert.equal(result.counts[11000],11000);
 assert(result.counts.slice(12000,13000).every(value=>value===null));
 assert.equal(result.counts[13000],13000);
 assert.equal(result.counts.at(-1),20094);
 assert.deepEqual(result.failedSegments.map(({firstBin,lastBinExclusive})=>[firstBin,lastBinExclusive]),[[10000,11000],[12000,13000]]);
 assert.match(result.failedSegments[0].error,/received 196 bytes/);
 assert.equal(mock.commands.at(-2),':D:0:1:20000:95');
 const trace=spectrumTrace(result);
 assert.equal(trace.connectgaps,false);
 assert.equal(trace.y[10000],null);
 assert.equal(trace.x[11000],(8000+11000*0.8)/1000);
});

test('MCS reports a total failure if no valid segment is available', async () => {
 const mock=rangeMock(command=>command === ':T:0:'?settingsBlock(2001):Buffer.from([1,2,3]));
 await assert.rejects(readMcsSpectrum({ip:'127.0.0.1',port:6342},0,mock), /No valid TAG0 segments received \(2 failed/);
 assert.deepEqual(mock.commands,[':T:0:',':2:0',':D:0:0:0:1000',':D:0:0:1000:1000',':2:0']);
});

test('monitor polls without any browser, calculates rate using actual timestamps and clears on changes', async () => {
 const endpoint={ip:'192.0.2.1',port:6342};
 let interval,tick,idx=0,cancelled=false,delay=0;
 const calls=[];
 const monitor=createMcsMonitor({live:true,getTarget:()=>endpoint,reader:async(target,channel)=>{
  calls.push({target,channel});
  const readAt=new Date(Date.UTC(2026,11,8)+[0,30000,75000,105000,135000,165000,195000,225000][idx]).toISOString();
  const counts=[10+idx*30,20+idx*60,30+idx*90];idx++;
  return {channel,counts,firstBinTimeNs:delay,binWidthNs:1000,numberOfBins:3,limit:4,readAt};
 },schedule(fn,ms){tick=fn;interval=ms;return 123;},unschedule(id){assert.equal(id,123);cancelled=true;}});
 monitor.start();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(interval,MCS_REFRESH_MS);
 assert.equal(interval,30000);
 assert.equal(calls.length,1);
 await tick();await tick(); // no browser requests before the background reads
 let state=monitor.snapshot();
 assert.equal(calls.length,3);
 assert.deepEqual(state.rate.points,[
  {sampleTimeUtc:'2026-12-08T00:00:00.000Z',elapsed:0,rate:null,driftNs:0},
  {sampleTimeUtc:'2026-12-08T00:00:30.000Z',elapsed:0.5,rate:6,driftNs:0},
  {sampleTimeUtc:'2026-12-08T00:01:15.000Z',elapsed:1.25,rate:4,driftNs:0},
 ]);
 assert.match(rateHistoryCsv(state.rate.points),/^elapsedMinutes,sampleTimeUtc,/);
 assert.match(rateHistoryCsv(state.rate.points),/1\.25,"2026-12-08T00:01:15\.000Z",4,/);
 const revision=state.rate.revision;
 monitor.select({range:[0.9,1.1]});
 assert.deepEqual(monitor.snapshot().rate.points,[]);
 await tick();await tick();
 state=monitor.snapshot();
 assert(state.rate.revision>revision);
 assert.deepEqual(state.rate.points,[
  {sampleTimeUtc:'2026-12-08T00:01:45.000Z',elapsed:0,rate:null,driftNs:0},
  {sampleTimeUtc:'2026-12-08T00:02:15.000Z',elapsed:0.5,rate:2,driftNs:0},
 ]);
 assert.match(state.rate.message,/2.00 events\/s/);
 delay=1000;await tick();
 state=monitor.snapshot();
 assert.equal(state.range,null);
 assert.deepEqual(state.rate.points,[{sampleTimeUtc:'2026-12-08T00:02:45.000Z',elapsed:0,rate:null,driftNs:0}]);
 monitor.select({channel:1});
 assert.deepEqual(monitor.snapshot().rate.points,[]);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(monitor.snapshot().channel,1);
 assert.equal(calls.at(-1).channel,1);
 monitor.stop();
 assert.equal(cancelled,true);
});

test('rate meter does not compare different missing-bin coverage or decreasing totals',()=>{
 const history=createMcsRateHistory();
 const sample=(counts,seconds)=>({counts,firstBinTimeNs:0,binWidthNs:1000,readAt:new Date(seconds*1000).toISOString()});
 history.add(sample([10,null,20],0));
 history.add(sample([20,null,40],30));
 assert.equal(history.points.at(-1).rate,1);
 history.add(sample([30,10,50],60));
 assert.equal(history.points.at(-1).rate,null);
 assert.match(history.message,/Valid bins changed/);
 history.add(sample([1,2,3],90));
 assert.equal(history.points.at(-1).rate,null);
 assert.match(history.message,/Counter reset/);
 history.add(sample([11,12,13],120));
 assert.equal(history.points.at(-1).rate,1);
});

test('browser uses the server rate history and forwards TAG/range changes and Read now', async () => {
 const control=value=>({value,events:{},addEventListener(name,fn){this.events[name]=fn;}});
 const selector=control('0'),readButton=control(''),plot={events:{},on(name,fn){this.events[name]=fn;}},ratePlot=control(''),status={},rateStatus={};
 const rateMenu={hidden:true,style:{},offsetWidth:100,offsetHeight:30,parentElement:{getBoundingClientRect:()=>({left:0,top:0,width:500,height:250})}};
 const clearHistoryButton=control('');clearHistoryButton.focus=()=>{};
 const detachButton={...control(''),focus(){}};
 const opened=[],alerts=[];
 let focusCount=0,popupAllowed=true;
 const popup={closed:false,focus(){focusCount++;}};
 ratePlot.ownerDocument={addEventListener(){},defaultView:{
  open(...args){opened.push(args);return popupAllowed?popup:null;},
  alert(message){alerts.push(message);},
 }};
 rateMenu.querySelector=selector=>selector==='#mcsDetachRatePlot'?detachButton:null;
 const metrics=['rate','temperature','centroid','fit','skewness','fwhm','mrp'].map((rateMetric,i)=>({
  ...control(''),dataset:{rateMetric,rateRegion:i<2?'left':'right'},focus(){},setAttribute(key,value){this[key]=value;}
 }));
 rateMenu.querySelectorAll=()=>metrics;
 ratePlot.getBoundingClientRect=()=>({left:0,top:0,width:500,height:250});
 ratePlot._fullLayout={xaxis:{_offset:66,_length:368},yaxis:{_offset:36,_length:169}};
 ratePlot.on=(name,fn)=>{ratePlot.events[name]=fn;};
 let channel=1,range=null,version=0,revision=0,points=[{elapsed:0.5,rate:6,driftNs:1.6,fit:{centerUs:16224.1234,centerSigmaNs:.1,
  driftNs:.4,driftSigmaNs:.01,fwhmNs:20,fwhmSigmaNs:.2,skewness:.13,skewnessSigma:.01,mrp:405600,mrpSigma:4000}}];
 const latestRateRead={};
 const posts=[];
 const ready=()=>new Promise(resolve=>setImmediate(resolve));
 const fetcher=async(url,options)=>{
  if(url==='/api/session')return {ok:true,json:async()=>({token:'test'})};
  if(options?.method==='POST'){
   const body=JSON.parse(options.body);posts.push(body);
   if(Object.hasOwn(body,'channel')&&body.channel!==channel){channel=body.channel;range=null;points=[];revision++;}
   else if(Object.hasOwn(body,'range')){range=body.range;points=[];revision++;}
   if(body.clearHistory===true){points=[];revision++;}
   version++;
  }
  return {ok:true,json:async()=>({mode:'live',channel,range,version,target:{ip:'192.0.2.1',port:6342},
   spectrum:{channel,counts:[1,2],firstBinTimeNs:16224000,acquisitionDelayNs:16224000,fstchan:2535000,binWidthNs:1.6,numberOfBins:2,limit:3,readAt:'2026-12-08T00:00:00Z'},
   rate:{revision,points,message:'3 events · 6.00 events/s'}})};
 };
 initializeMcsPlot({plot,status,selector,readButton,ratePlot,rateStatus,latestRateRead,rateMenu,clearHistoryButton,fetcher,plotly:{react:async(element,traces,layout,config)=>{element.data=traces;element.layout=layout;element.config=config;}},schedule(){}});
 await ready();
 assert.equal(latestRateRead.textContent,'Rate 6.00 events/s · Fit center 16224.12340(10) µs');
 assert.equal(selector.value,'1','reopened browser uses server TAG');
 assert.deepEqual(ratePlot.data[0].y,[6]);
 assert.deepEqual(ratePlot.data[1].y,[1.6]);
 assert.equal(ratePlot.data[1].yaxis,'y2');
 assert.equal(ratePlot.layout.yaxis2.title.text,'Centroid Δt [ns]');
 assert.equal(ratePlot.layout.yaxis2.side,'right');
 assert.equal(plot.layout.margin.t,36);
 assert.equal(ratePlot.layout.margin.t,36);
 assert.equal(plot.config.displayModeBar,true);
 assert.equal(plot.config.scrollZoom,true);
 assert.notEqual(ratePlot.config.scrollZoom,true);
 assert.equal(ratePlot.config.displayModeBar,true);
 assert.match(status.textContent,/Acquisition delay: 16\.224000 ms/);
 assert.match(status.title,/Raw MCS fstchan: 2535000/);
 const click=(x,y=70)=>({shiftKey:true,button:0,clientX:x,clientY:y,preventDefault(){},stopPropagation(){}});
 // Axis-specific menu entries; selection never sends device/control requests.
 ratePlot.events.click(click(30));assert.equal(rateMenu.hidden,false);
 assert.equal(detachButton.hidden,true);
 assert.deepEqual(metrics.filter(b=>!b.hidden).map(b=>b.dataset.rateMetric),['rate','temperature']);
 metrics[1].events.click();await ready();
 assert.match(latestRateRead.textContent,/Rate 6\.00 events\/s/);
 assert.equal(ratePlot.layout.yaxis.title.text,'Temperature [°C]');assert.deepEqual(ratePlot.data[0].y,[null]);
 ratePlot.events.contextmenu(click(470));assert.deepEqual(metrics.filter(b=>!b.hidden).map(b=>b.dataset.rateMetric),['centroid','fit','skewness','fwhm','mrp']);
 metrics[3].events.click();await ready();
 assert.deepEqual(ratePlot.data[1].y,[.4]);assert.deepEqual(ratePlot.data[2].error_y.array,[.01]);
 ratePlot.events.click(click(470));metrics[4].events.click();await ready();
 assert.deepEqual(ratePlot.data[1].y,[13]);
 ratePlot.events.click(click(470));metrics[5].events.click();await ready();
 assert.deepEqual(ratePlot.data[1].y,[20]);assert.deepEqual(ratePlot.data[2].error_y.array,[.2]);
 ratePlot.events.plotly_relayout({'yaxis2.range':[19.95,20.05]});await ready();
 assert.equal(ratePlot.data.length,2,'errors bigger than manually zoomed span are suppressed');
 ratePlot.events.plotly_relayout({'yaxis2.autorange':true});await ready();
 assert.equal(ratePlot.data.length,3);
 ratePlot.events.click(click(470));metrics[6].events.click();await ready();
 assert.equal(ratePlot.layout.yaxis2.title.text,'MRP');
 assert.deepEqual(ratePlot.data[1].y,[405600]);
 assert.deepEqual(ratePlot.data[2].error_y.array,[4000]);
 assert.equal(ratePlot.data[1].mode,'markers');
 assert.equal(posts.length,0);
 ratePlot.events.click(click(30));metrics[0].events.click();await ready();
 ratePlot.events.click(click(470));metrics[2].events.click();await ready();

 plot.events.plotly_relayout({'xaxis.range[0]':16224,'xaxis.range[1]':16224.001});
 await ready();
 assert.deepEqual(posts.at(-1),{range:[16224,16224.001]});
 assert.deepEqual(ratePlot.data[0].y,[]);
 assert.deepEqual(ratePlot.data[1].y,[]);
 plot.events.plotly_relayout({'xaxis.autorange':true});
 await ready();
 assert.deepEqual(posts.at(-1),{range:null});
 selector.value='0';selector.events.change();await ready();
 assert.deepEqual(posts.at(-1),{channel:0});
 readButton.events.click();await ready();
 assert.deepEqual(posts.at(-1),{readNow:true});
 ratePlot.events.click({shiftKey:true,button:0,clientX:120,clientY:70,preventDefault(){},stopPropagation(){}});
 assert.equal(rateMenu.hidden,false);
 assert.equal(detachButton.hidden,false);
 detachButton.events.click();
 assert.equal(rateMenu.hidden,true);
 assert.deepEqual(opened,[['/rate-meter.html','mrtof-rate-meter','popup,width=900,height=540']]);
 detachButton.events.click();
 assert.equal(opened.length,1);
 assert.equal(focusCount,2);
 popup.closed=true;popupAllowed=false;
 detachButton.events.click();
 assert.equal(opened.length,2);
 assert.match(alerts[0],/Allow pop-ups/);
 ratePlot.events.click(click(120));
 clearHistoryButton.events.click();await ready();
 assert.equal(rateMenu.hidden,true);
 assert.deepEqual(posts.at(-1),{clearHistory:true});
 assert.deepEqual(ratePlot.data[0].y,[]);
 assert.deepEqual(ratePlot.data[1].y,[]);

 const detachedPlot=control(''),detachedStatus={},detachedNote={};
 const detachedClear={...control(''),focus(){}};
 detachedPlot.ownerDocument=ratePlot.ownerDocument;
 const detachedView=initializeMcsPlot({ratePlot:detachedPlot,rateStatus:detachedStatus,latestRateRead:detachedNote,fetcher,
  detachedRate:true,rateMenu,clearHistoryButton:detachedClear,
  plotly:{react:async(element,traces)=>{element.data=traces;}},schedule(){}});
 await ready();
 assert.deepEqual(detachedPlot.data[0].y,[]);
 assert.equal(detachedNote.textContent,'Waiting for a rate read…');
 points=[{sampleTimeUtc:'2026-12-08T00:00:30.000Z',elapsed:1,rate:8,driftNs:2,fit:{centerUs:16224.1}}];version++;
 await detachedView.refresh();
 assert.equal(detachedNote.textContent,'Rate 8.00 events/s · Fit center 16224.100000 µs');
 assert.deepEqual(detachedPlot.data[0].y,[8]);
 assert.deepEqual(detachedPlot.data[1].y,[2]);
 const postCount=posts.length;
 detachedClear.events.click();
 await ready();
 assert.equal(posts.length,postCount);
 assert.deepEqual(detachedPlot.data[0].y,[]);
 points=[...points,{sampleTimeUtc:'2026-12-08T00:01:00.000Z',elapsed:1.5,rate:0}];version++;
 await detachedView.refresh();
 assert.equal(detachedNote.textContent,'Rate 0.00 events/s · Fit center —');
 assert.deepEqual(detachedPlot.data[0].y,[0]);
});

test('plot marks a partial refresh and shows acquisition delay without filling gaps', async()=>{
 const plot={},status={},selector={value:'1',addEventListener(){}};
 const fetcher=async url=>{
  if(url==='/api/session')return {ok:true,json:async()=>({token:'test'})};
  return {ok:true,json:async()=>({mode:'live',version:1,channel:1,range:null,target:{ip:'192.0.2.1',port:6342},spectrum:{
   channel:1,counts:[0,null,7],numberOfBins:3,receivedBins:2,limit:4,firstBinTimeNs:16224000,acquisitionDelayNs:16224000,fstchan:2535000,binWidthNs:1.6,
   failedSegments:[{firstBin:1,lastBinExclusive:2,error:'received 196 bytes'}],readAt:'2026-12-08T00:00:00Z'},
   rate:{revision:0,points:[],message:'Waiting'}})};
 };
 initializeMcsPlot({plot,status,selector,fetcher,plotly:{react:async(element,traces)=>{element.data=traces;}},schedule(){}});
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(plot.data[0].y,[0,null,7]);
 assert.match(status.textContent,/Partial spectrum · Updated/);
 assert.match(status.textContent,/Acquisition delay: 16\.224000 ms/);
 assert.match(status.title,/received 196 bytes/);
});

test('MCS delay stays fixed at 6.4 ns per step while histogram spacing changes', () => {
 const payload=settingsBlock(20096,2535750);
 for (const shift of [0,3,4,5,6,10]) {
  payload.writeUInt32LE(shift,40);
  const settings=decodeMcsSettings(payload);
  assert.equal(settings.acquisitionDelayNs,16228800);
  const trace=spectrumTrace({...settings,channel:1,counts:[5,6]});
  assert.equal(trace.x[0],16228.8);
  assert.ok(Math.abs(trace.x[1]-trace.x[0]-0.0001*2**shift)<1e-8);
 }
});

test('production-style server lifecycle begins MCS polling before any browser request',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mrtof-mcs-background-'));
 const settingsFile=join(dir,'settings.json');
 await writeFile(settingsFile,JSON.stringify({devicePreferences:{mcsIP:'192.0.2.1',mcsPort:''}}));
 let calls=0;
 const server=createApp({live:true,logMcs:true,settingsFile,mcsReader:async(target,channel)=>{
  calls++;
  return {channel,counts:[1,2],firstBinTimeNs:0,binWidthNs:1.6,numberOfBins:2,limit:3,readAt:new Date().toISOString()};
 }});
 try {
  assert.equal(calls,0);
  server.emit('listening'); // Exercise startup without opening a TCP port.
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
 } finally {
  server.emit('close');
  await rm(dir,{recursive:true,force:true});
 }
});

test('incremental spectrum centroids measure drift against the first cumulative spectrum',()=>{
 const history=createMcsRateHistory();
 const sample=(counts,seconds)=>({counts,firstBinTimeNs:16224000,binWidthNs:1.6,readAt:new Date(seconds*1000).toISOString()});
 const first=[0,100,0,0];
 history.add(sample(first,0));
 assert.equal(history.referenceCentroidNs,16224001.6);
 assert.deepEqual(history.points,[{sampleTimeUtc:'1970-01-01T00:00:00.000Z',elapsed:0,rate:null,driftNs:0}]);
 // Retained histogram is independent of any later mutation of the caller's array.
 first[1]=9999;
 history.add(sample([0,100,30,0],30));
 assert.equal(history.points.at(-1).rate,1);
 assert.equal(history.points.at(-1).driftNs,1.6);
 history.add(sample([10,100,30,0],60));
 assert.equal(history.points.at(-1).driftNs,-1.6);
 history.add(sample([10,100,30,0],90));
 assert.equal(history.points.at(-1).rate,0);
 assert.equal(history.points.at(-1).driftNs,null);
 // Positive total difference but one bin decreased: no physical residual centroid.
 history.add(sample([9,100,60,0],120));
 assert.equal(history.points.at(-1).driftNs,null);
 history.reset();
 assert.equal(history.referenceCentroidNs,null);
 assert.deepEqual(history.points,[]);
});

test('drift uses the selected TOF window and skips differences with unequal coverage',()=>{
 const history=createMcsRateHistory();
 const sample=(counts,seconds)=>({counts,firstBinTimeNs:0,binWidthNs:1000,readAt:new Date(seconds*1000).toISOString()});
 const range=[1,3];
 history.add(sample([10000,20,0,0,10000],0),range);
 assert.equal(history.referenceCentroidNs,1000);
 history.add(sample([20000,20,0,10,30000],30),range);
 assert.equal(history.points.at(-1).driftNs,2000);
 history.add(sample([20000,20,null,20,30000],60),range);
 assert.equal(history.points.at(-1).driftNs,null);
 history.add(sample([20000,20,null,30,30000],90),range);
 assert.equal(history.points.at(-1).driftNs,null);
 history.reset();
 history.add(sample([0,0,0,0,0],0),range);
 assert.equal(history.referenceCentroidNs,null);
 history.add(sample([0,0,15,0,0],30),range);
 assert.equal(history.referenceCentroidNs,2000);
 assert.equal(history.points.at(-1).driftNs,0);
});

test('MCS status runtime is decoded and restart during a segmented read discards the mixed spectrum',async()=>{
 assert.deepEqual(decodeMcsAcquisitionStatus(statusBlock(12.3455)),{runtimeMs:12345.5,running:true});
 assert.deepEqual(decodeMcsAcquisitionStatus(statusBlock(12.3455,3)),{runtimeMs:12345.5,running:true});
 assert.throws(()=>decodeMcsAcquisitionStatus(statusBlock(12.3455,8)),/Unknown MCS acquisition state/);
 assert.throws(()=>decodeMcsAcquisitionStatus(Buffer.alloc(8)),/status length/);
 assert.throws(()=>decodeMcsAcquisitionStatus(statusBlock(-1)),/Invalid MCS acquisition runtime/);
 let index=0;
 const mock=rangeMock(command=>command === ':T:0:'?settingsBlock(3):encodeCounts([1,2]),()=>statusBlock([90,1][index++]));
 await assert.rejects(readMcsSpectrum({ip:'127.0.0.1',port:6342},0,mock),error=>{
  assert.equal(error.runtimeResetDuringRead,true);
  assert.equal(error.runtimeMs,1000);
  assert.deepEqual(error.acquisition,{running:true,runtimeMs:1000});
  return /restarted during/.test(error.message);
 });
 assert.deepEqual(mock.commands,[':T:0:',':2:0',':D:0:0:0:2',':2:0']);
});

test('stopped MCS status retains its runtime even with a nonzero start-event count',async()=>{
 const states=[1,0];
 const mock=rangeMock(command=>command === ':T:0:'?settingsBlock(3):encodeCounts([1,2]),
  ()=>statusBlock(1090.956,states.shift()));
 const spectrum=await readMcsSpectrum({ip:'127.0.0.1',port:6342},0,mock);
 assert.deepEqual(spectrum.acquisition,{running:false,runtimeMs:1090956});
});

test('unavailable status does not prevent a valid spectrum from being published',async()=>{
 const mock=rangeMock(command=>command === ':T:0:'?settingsBlock(3):encodeCounts([1,2]),()=>Buffer.alloc(8));
 const spectrum=await readMcsSpectrum({ip:'127.0.0.1',port:6342},0,mock);
 assert.deepEqual(spectrum.counts,[1,2]);
 assert.equal(spectrum.runtimeMs,null);
 assert.equal(spectrum.acquisition,null);
 assert.match(spectrum.runtimeError,/status length/);
});

test('runtime decrease preserves historical rates, clears old drift, and skips the cross-run rate',async()=>{
 const endpoint={ip:'192.0.2.1',port:6342};
 const samples=[
  {runtimeMs:30000,counts:[10,0]},
  {runtimeMs:60000,counts:[10,30]},
  {runtimeMs:5000,counts:[0,100]}, // larger count total but smaller hardware runtime
  {runtimeMs:35000,counts:[30,100]},
 ];
 let index=0;
 const monitor=createMcsMonitor({live:true,getTarget:()=>endpoint,reader:async(target,channel)=>{
  const sample=samples[index];
  return {...sample,channel,firstBinTimeNs:1000,binWidthNs:1.6,numberOfBins:2,limit:3,
   readAt:new Date(index++*30000).toISOString()};
 }});
 await monitor.poll();await monitor.poll();
 let state=monitor.snapshot();
 assert.equal(state.rate.points[1].rate,1);
 assert.equal(state.rate.points[1].driftNs,1.6);
 const before=state.rate.revision,driftBefore=state.rate.driftRevision;
 await monitor.poll();
 state=monitor.snapshot();
 assert.equal(state.rate.revision,before);
 assert(state.rate.driftRevision>driftBefore);
 assert.deepEqual(state.rate.points,[
  {sampleTimeUtc:'1970-01-01T00:00:00.000Z',elapsed:0,rate:null,driftNs:null},
  {sampleTimeUtc:'1970-01-01T00:00:30.000Z',elapsed:0.5,rate:1,driftNs:null},
  {sampleTimeUtc:'1970-01-01T00:01:00.000Z',elapsed:1,rate:null,driftNs:0},
 ]);
 assert.equal(state.rate.referenceCentroidNs,1001.6);
 await monitor.poll();
 state=monitor.snapshot();
 assert.deepEqual(state.rate.points.at(-1),{sampleTimeUtc:'1970-01-01T00:01:30.000Z',elapsed:1.5,rate:1,driftNs:-1.6});
 monitor.select({clearHistory:true});
 assert.deepEqual(monitor.snapshot().rate.points,[]);
 assert.equal(monitor.snapshot().rate.referenceCentroidNs,null);
});

test('mid-read restart reported by the reader clears drift but not historical rate',async()=>{
 const endpoint={ip:'192.0.2.1',port:6342};
 let index=0;
 const monitor=createMcsMonitor({live:true,getTarget:()=>endpoint,reader:async(target,channel)=>{
  const i=index++;
  if(i===2)throw Object.assign(Error('mixed spectrum'),{runtimeMs:100,runtimeAtStartMs:60000,runtimeResetDuringRead:true});
  return {channel,counts:[10+i*30,0],firstBinTimeNs:0,binWidthNs:1.6,numberOfBins:2,limit:3,
    runtimeMs:i===3?30100:30000+i*30000,readAt:new Date(i*30000).toISOString()};
 }});
 await monitor.poll();await monitor.poll();await monitor.poll();
 let state=monitor.snapshot();
 assert.equal(state.spectrum,null);
 assert.equal(state.rate.points[1].rate,1);
 assert(state.rate.points.every(p=>p.driftNs===null));
 await monitor.poll();
 state=monitor.snapshot();
 assert.equal(state.rate.points.at(-1).rate,null);
 assert.equal(state.rate.points.at(-1).driftNs,0);
});

test('rate menu region follows plot geometry and error filtering handles missing and excessive uncertainties',()=>{
 const plot={_fullLayout:{xaxis:{_offset:60,_length:200},yaxis:{_offset:30,_length:100}},
  getBoundingClientRect:()=>({left:100,top:50,width:320,height:160})};
 const at=(x,y)=>rateContextRegion(plot,{clientX:x,clientY:y});
 assert.equal(at(130,100),'left');assert.equal(at(250,100),'plot');assert.equal(at(390,100),'right');
 assert.equal(at(250,65),null);assert.equal(at(250,195),null);
 const points=[{elapsed:0,rate:2,fit:{fwhmNs:10,fwhmSigmaNs:.2,skewness:.05,skewnessSigma:.02}},
  {elapsed:1,rate:3,fit:{fwhmNs:11,fwhmSigmaNs:50,skewness:.1,skewnessSigma:2}},
  {elapsed:2,fit:{fwhmNs:10.5,fwhmSigmaNs:null}},{elapsed:3}];
 let figure=rateTraces(points,'rate','fwhm');
 assert.equal(figure.traces[0].mode,'lines+markers');
 assert.equal(figure.traces[1].mode,'markers');
 assert.equal(figure.traces[1].marker.color,'#c36a22');
 assert.deepEqual(figure.traces[1].y,[10,11,10.5,null]);
 assert.deepEqual(figure.traces[2].x,[0]);assert.deepEqual(figure.traces[2].error_y.array,[.2]);
 assert.equal(figure.traces[2].mode,'markers');
 assert.equal(figure.traces[2].marker.color,figure.traces[1].marker.color);
 assert.equal(figure.traces[2].error_y.visible,true);
 figure=rateTraces(points,'temperature','skewness',[0,15]);
 assert.deepEqual(figure.traces[0].y,[null,null,null,null]);
 assert.deepEqual(figure.traces[1].y,[5,10,null,null]);
 assert.deepEqual(figure.traces[2].error_y.array,[2]);
});

test('automatic DEG residual fitting logs metrics and uncertainty, rejects bad residuals and resets fit drift on a new acquisition',async()=>{
 const endpoint={ip:'192.0.2.1',port:6342};
 const cumulative=[[10,10,10,10,10,10,10],[10,11,13,20,14,12,10],[10,13,18,29,20,14,10],
  [10,13,18,29,20,14,10],[9,15,20,30,21,15,11],[1,2,3,4,3,2,1],[2,4,6,8,6,4,2]];
 let index=0,requests=[];
 const monitor=createMcsMonitor({live:true,getTarget:()=>endpoint,reader:async(_,channel)=>{
  const i=index++;return {channel,counts:cumulative[i],firstBinTimeNs:10000,binWidthNs:1,numberOfBins:7,limit:8,
   runtimeMs:i<5?30000*(i+1):30000*(i-4),readAt:new Date(i*30000).toISOString()};
 },fitter:async req=>{
  requests.push(req);const i=requests.length;
  if(i===3)throw Error('Synthetic fit failure');
  return {success:true,model:'dualExpGaussian',params:{center:{value:10.003+i*.0002,sigma:.0001},sigma:{value:.001,sigma:.00002},amplitude:{value:10+i,sigma:2},leftSwitching:{value:.0008,sigma:.0001},rightSwitching:{value:.0012,sigma:.0001},fwhm:{value:.002,sigma:.0002}},
   metrics:{skewness:.2,skewnessSigma:.03}};
 }});
 await monitor.poll();assert.equal(requests.length,0);
 await monitor.poll();
 assert.deepEqual(requests[0].points.map(p=>p.y),[0,1,3,10,4,2,0]);
 assert.equal(requests[0].model,'dualExpGaussian');
 let point=monitor.snapshot().rate.points.at(-1);
 assert.equal(point.fit.driftNs,0);assert.equal(point.fit.driftSigmaNs,0);assert.equal(point.fit.fwhmNs,2);
 assert.equal(point.fit.fwhmSigmaNs,.2);assert.equal(point.fit.skewnessSigma,.03);
 await monitor.poll();point=monitor.snapshot().rate.points.at(-1);
 for(const [key,p] of Object.entries(monitor.snapshot().rate.points[1].fit.params))assert.deepEqual(requests[1].initialFitState.params[key],{value:p.value});
 assert.ok(Math.abs(point.fit.driftNs-.2)<1e-9);
 assert.ok(Math.abs(point.fit.driftSigmaNs-Math.hypot(.1,.1))<1e-12);
 await monitor.poll();await monitor.poll();assert.equal(requests.length,2,'empty and negative residuals are not fitted');
 await monitor.poll();
 assert.equal(monitor.snapshot().rate.referenceFitCenterUs,null);
 assert.ok(monitor.snapshot().rate.points.every(p=>!p.fit));
 await monitor.poll();point=monitor.snapshot().rate.points.at(-1);
 assert.equal(point.fitError,'Synthetic fit failure');assert.equal(point.rate,16/30);
 assert.equal(monitor.snapshot().error,null,'fit failure does not mark the MCS read as failed');
});

test('fit finishing after a history clear cannot repopulate it',async()=>{
 let i=0,finish;
 const monitor=createMcsMonitor({live:true,getTarget:()=>({ip:'192.0.2.1',port:6342}),reader:async(_,channel)=>{
  const n=i++;return {channel,counts:Array.from({length:8},(_,j)=>(n+1)*(j+1)),firstBinTimeNs:100,binWidthNs:1,numberOfBins:8,readAt:new Date(n*30000).toISOString()};
 },fitter:()=>new Promise(resolve=>{finish=resolve;})});
 await monitor.poll();const read=monitor.poll();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(typeof finish,'function');
 monitor.select({clearHistory:true});
 finish({success:true,model:'dualExpGaussian',params:{center:{value:.104,sigma:.001},fwhm:{value:.002,sigma:.001}},metrics:{skewness:.1}});
 await read;
 assert.deepEqual(monitor.snapshot().rate.points,[]);assert.equal(monitor.snapshot().rate.referenceFitCenterUs,null);
});

test('residual fit warm start is used only for an immediately preceding successful fit',async()=>{
 const target={ip:'192.0.2.1',port:6342},requests=[];
 let i=0;
 const monitor=createMcsMonitor({live:true,getTarget:()=>target,reader:async(_,channel)=>{
  const n=i++;return {channel,counts:[0,n*2,n*6,n*10,n*6,n*2,0],firstBinTimeNs:10000,binWidthNs:1,numberOfBins:7,readAt:new Date(n*30000).toISOString()};
 },fitter:async req=>{
  requests.push(req);
  if(requests.length===2||requests.length===3)throw Error('failed');
  return {success:true,model:'dualExpGaussian',params:{center:{value:10.0034,sigma:.0001},sigma:{value:.001,sigma:.0001},
   amplitude:{value:9,sigma:1},leftSwitching:{value:.0009,sigma:.0001},rightSwitching:{value:.0011,sigma:.0001},fwhm:{value:.002,sigma:.0002}},
   metrics:{skewness:.1,skewnessSigma:.01}};
 }});
 await monitor.poll();await monitor.poll();await monitor.poll();await monitor.poll();
 assert.equal(requests.length,4);
 assert.equal(requests[0].initialFitState.params.amplitude.value,10);
 assert.equal(requests[1].initialFitState.params.amplitude.value,9);
 assert.equal(requests[2].initialFitState.params.amplitude.value,10);
 assert.equal(requests[3].initialFitState.params.amplitude.value,10);
 assert.match(monitor.snapshot().rate.points[2].fitError,/Warm-start fit: failed.*Fresh-estimate retry: failed/);
 assert.equal(monitor.snapshot().rate.points[2].fit,undefined);
});

test('a selected ROI controls all rate and fit data independently of zoom',async()=>{
 const endpoint={ip:'192.0.2.1',port:6342};
 let reads=0,requests=[];
 const monitor=createMcsMonitor({live:true,getTarget:()=>endpoint,reader:async(_,channel)=>{
  const n=++reads;
  return {channel,counts:Array.from({length:10},(_,j)=>n*(j>=2&&j<=8?10:1000)),
   firstBinTimeNs:0,binWidthNs:1000,numberOfBins:10,limit:11,readAt:new Date(n*30000).toISOString()};
 },fitter:async request=>{
  requests.push(request);
  return {success:true,model:'dualExpGaussian',params:{center:{value:5,sigma:.001},sigma:{value:1,sigma:.1},amplitude:{value:10,sigma:1},
   leftSwitching:{value:1,sigma:.1},rightSwitching:{value:1,sigma:.1},fwhm:{value:2,sigma:.1}},metrics:{skewness:.1,skewnessSigma:.01}};
 }});
 await monitor.poll();
 monitor.select({roi:[8,2]});
 assert.deepEqual(monitor.snapshot().roi,[2,8]);
 assert.deepEqual(monitor.snapshot().rate.points,[]);
 await monitor.poll();await monitor.poll();
 let before=monitor.snapshot();
 assert.equal(before.rate.points.at(-1).rate,70/30);
 assert.equal(requests.length,1);
 assert.deepEqual(requests[0].points.map(p=>p.x),[2,3,4,5,6,7,8]);
 assert.deepEqual(requests[0].points.map(p=>p.y),Array(7).fill(10));
 assert.ok(before.rate.points.at(-1).fit);
 for(const range of [[3,4],[0,1],null,[4,5]]){
  const after=monitor.select({range});
  assert.deepEqual(after.range,range);
  assert.deepEqual(after.roi,[2,8]);
  assert.equal(after.rate.revision,before.rate.revision);
  assert.equal(after.rate.driftRevision,before.rate.driftRevision);
  assert.deepEqual(after.rate.points,before.rate.points);
  assert.equal(after.rate.referenceFitCenterUs,before.rate.referenceFitCenterUs);
  assert.ok(after.version>before.version);
  before=after;
 }
 assert.deepEqual(monitor.select({roi:[8,2]}).rate.points,before.rate.points);
 await monitor.poll();
 assert.equal(monitor.snapshot().rate.points.at(-1).rate,70/30);
 assert.deepEqual(requests[1].points.map(p=>p.x),[2,3,4,5,6,7,8]);
 assert.equal(requests[1].initialFitState.params.center.value,5);
 assert.throws(()=>monitor.select({roi:[1,1]}),/Invalid MCS TOF roi/);
 const original=monitor.snapshot();
 assert.throws(()=>monitor.select({expandFrom:[2,8],roi:[3,9]}),/Cannot expand/);
 assert.throws(()=>monitor.select({expandFrom:[3,8],roi:[1,9]}),/Cannot expand/);
 const wider=monitor.select({expandFrom:[2,8],roi:[1,9]});
 assert.deepEqual(wider.rate,original.rate);
 assert.deepEqual(wider.range,[4,5]);
 await monitor.poll();
 const expanded=monitor.snapshot().rate;
 assert.equal(expanded.points.length,original.rate.points.length+1);
 assert.equal(expanded.points.at(-1).rate,2070/30);
 assert.equal(expanded.points.at(-1).driftNs,0);
 assert.equal(expanded.referenceFitCenterUs,original.rate.referenceFitCenterUs);
 assert.deepEqual(requests.at(-1).points.map(p=>p.y),[1000,10,10,10,10,10,10,10,1000]);
 const changed=monitor.select({roi:[2,7]});
 assert.deepEqual(changed.rate.points,[]);
 assert.ok(changed.rate.revision>before.rate.revision);
 await monitor.poll();await monitor.poll();
 assert.equal(monitor.snapshot().rate.points.at(-1).rate,60/30);
 const cleared=monitor.select({roi:null});
 assert.deepEqual(cleared.rate.points,[]);assert.equal(cleared.roi,null);assert.deepEqual(cleared.range,[4,5]);
 await monitor.poll();await monitor.poll();
 assert.equal(monitor.snapshot().rate.points.at(-1).rate,20/30);
 monitor.select({channel:1});assert.equal(monitor.snapshot().roi,null);
});

test('an acquisition restart keeps the selected ROI and historical rates',async()=>{
 let i=0;
 const samples=[{counts:[5,10,100],runtimeMs:30000},{counts:[10,20,200],runtimeMs:60000},
  {counts:[15,30,300],runtimeMs:90000},{counts:[1,2,50],runtimeMs:1000},{counts:[3,7,80],runtimeMs:31000}];
 const monitor=createMcsMonitor({live:true,getTarget:()=>({ip:'192.0.2.1',port:6342}),reader:async(_,channel)=>{
  const n=i++;return {...samples[n],channel,firstBinTimeNs:0,binWidthNs:1000,numberOfBins:3,readAt:new Date(n*30000).toISOString()};
 }});
 await monitor.poll();monitor.select({roi:[0,1]});
 await monitor.poll();await monitor.poll();
 const before=monitor.snapshot();
 assert.equal(before.rate.points.at(-1).rate,15/30);
 await monitor.poll();
 const restarted=monitor.snapshot();
 assert.deepEqual(restarted.roi,[0,1]);
 assert.equal(restarted.rate.revision,before.rate.revision);
 assert.equal(restarted.rate.points[1].rate,15/30);
 assert.equal(restarted.rate.points.at(-1).rate,null);
 await monitor.poll();
 assert.equal(monitor.snapshot().rate.points.at(-1).rate,7/30);
});

test('rate hover hints use physics uncertainty notation even if an error bar is suppressed',()=>{
 assert.equal(rateHoverValue(100,5.1),'100.0(5.1)');
 assert.equal(rateHoverValue(100,.51),'100.00(51)');
 assert.equal(rateHoverValue(100,.051),'100.000(51)');
 assert.equal(rateHoverValue(100,null),'100.000');
 assert.equal(rateHoverValue(0,0),'0.000(0)');
 assert.equal(rateHoverValue(-1.2346,.0123),'-1.235(12)');
 const points=[{elapsed:0,rate:100,rateSigma:5.1,fit:{fwhmNs:100,fwhmSigmaNs:.51,skewness:.1234,skewnessSigma:.0051}},
  {elapsed:1,fit:{fwhmNs:101,fwhmSigmaNs:5.1}}];
 const f=rateTraces(points,'rate','fwhm',[99,102]);
 assert.deepEqual(f.traces[0].customdata,['100.0(5.1)','']);
 assert.deepEqual(f.traces[1].customdata,['100.00(51)','101.0(5.1)']);
 assert.deepEqual(f.traces[2].error_y.array,[.51]);
 assert.match(f.traces[1].hovertemplate,/%\{customdata\}/);
 assert.equal(rateTraces(points,'rate','skewness').traces[1].customdata[0],'12.34(51)');
});

test('a converged fit with missing covariance cannot permanently suppress fit drift uncertainties',async()=>{
 const target={ip:'192.0.2.1',port:6342};
 let read=0,fit=0;
 const monitor=createMcsMonitor({live:true,getTarget:()=>target,reader:async(_,channel)=>{
  const n=read++;return {channel,counts:[0,n*2,n*6,n*10,n*6,n*2,0],
   firstBinTimeNs:10000,binWidthNs:1,numberOfBins:7,readAt:new Date(n*30000).toISOString()};
 },fitter:async()=>{
  const n=fit++,sigma=[null,null,.0002,.0003,null,null,.0004][n];
  return {success:true,model:'dualExpGaussian',params:{center:{value:10.003+n*.0001,sigma},
   fwhm:{value:.002,sigma:sigma===null?null:.0001}},metrics:{skewness:.2,skewnessSigma:sigma===null?null:.01},
   warning:sigma===null?'Uncertainties unavailable: a parameter reached a bound.':null};
 }});
 await monitor.poll();await monitor.poll();await monitor.poll();
 const provisional=monitor.snapshot();
 assert.equal(provisional.rate.referenceFitCenterSigmaNs,null);
 assert.equal(provisional.rate.points.at(-1).fit.driftSigmaNs,null);
 assert.match(provisional.rate.points.at(-1).fit.driftUncertaintyReason,/Provisional reference/);
 const diagnostic=rateTraces(provisional.rate.points,'rate','fit');
 assert.match(diagnostic.traces[1].text.at(-1),/Reference center σ: unavailable/);
 assert.match(diagnostic.traces[1].text.at(-1),/parameter reached a bound/);
 await monitor.poll();
 const definitive=monitor.snapshot();
 assert.equal(definitive.rate.referenceFitCenterSigmaNs,.2);
 assert.ok(Math.abs(definitive.rate.referenceFitCenterUs-10.0032)<1e-10);
 assert.equal(definitive.rate.points.length,4,'no history discarded');
 assert.equal(definitive.rate.revision,provisional.rate.revision);
 assert.ok(definitive.rate.driftRevision>provisional.rate.driftRevision);
 assert.ok(Math.abs(definitive.rate.points[1].fit.driftNs+.2)<1e-9);
 assert.equal(definitive.rate.points[1].fit.driftSigmaNs,null);
 assert.match(definitive.rate.points[1].fit.driftUncertaintyReason,/Current fit center/);
 assert.equal(definitive.rate.points[3].fit.driftNs,0);
 assert.equal(definitive.rate.points[3].fit.driftSigmaNs,0);
 await monitor.poll();
 let latest=monitor.snapshot().rate.points.at(-1).fit;
 assert.ok(Math.abs(latest.driftSigmaNs-Math.hypot(.2,.3))<1e-12);
 assert.equal(latest.referenceCenterSigmaNs,.2);
 assert.equal(latest.driftUncertaintyReason,null);
 const narrow=rateTraces(monitor.snapshot().rate.points,'rate','fit',[0,.1]);
 assert.match(narrow.traces[1].text.at(-1),/Error bar suppressed/);
 assert.match(narrow.traces[1].text.at(-1),/Reference center σ: 0.200 ns/);
 const wide=rateTraces(monitor.snapshot().rate.points,'rate','fit',[-1,1]);
 assert.ok(wide.traces[2].error_y.array.some(v=>Math.abs(v-Math.hypot(.2,.3))<1e-12));
 await monitor.poll();latest=monitor.snapshot().rate.points.at(-1).fit;
 assert.equal(latest.driftSigmaNs,null);
 assert.match(latest.driftUncertaintyReason,/Current fit center/);
 await monitor.poll();latest=monitor.snapshot().rate.points.at(-1).fit;
 assert.ok(Math.abs(latest.driftSigmaNs-Math.hypot(.2,.4))<1e-12);
 assert.equal(monitor.snapshot().rate.referenceFitCenterSigmaNs,.2);
});

test('spectrum reads preserve an active ROI and the actual newer viewport even before a zoom relayout arrives',async()=>{
 const ready=()=>new Promise(resolve=>setImmediate(resolve));
 const plot={events:{},on(name,fn){this.events[name]=fn;}},status={},selector={value:'0',addEventListener(){}};
 const posts=[],draws=[];
 let refresh,version=0,readAt=0,range=[10,20],roi=[12,13],holdRender=false,releaseRender,renderStarted;
 const fetcher=async(url,opts)=>{
  if(url==='/api/session')return {ok:true,json:async()=>({token:'view-test'})};
  if(opts?.method==='POST'){
   const body=JSON.parse(opts.body);posts.push(body);
   if(Object.hasOwn(body,'range'))range=body.range;
   version++;
  }
  const state={mode:'live',channel:0,target:{ip:'192.0.2.1',port:6342},
   range:range?[...range]:null,roi:[...roi],version,spectrum:{channel:0,counts:[1,2],
    firstBinTimeNs:0,binWidthNs:1,numberOfBins:2,readAt:new Date(readAt*30000).toISOString()}};
  return {ok:true,json:async()=>state};
 };
 initializeMcsPlot({plot,status,selector,fetcher,schedule(fn){refresh=fn;},
  plotly:{react:async(element,traces,layout)=>{
   draws.push(layout);
   if(holdRender){
    holdRender=false;
    await new Promise(resolve=>{releaseRender=resolve;renderStarted?.();});
   }
   element.layout=layout;
   element._fullLayout={xaxis:{autorange:layout.xaxis.autorange,range:layout.xaxis.range??[0,30]}};
  }}});
 await ready();
 assert.deepEqual(draws.at(-1).xaxis.range,[10,20]);
 const revision=draws.at(-1).uirevision;
 // The native trackpad zoom has already moved the axis, but its debounced
 // relayout has not arrived. A new MCS read must capture, not undo, that zoom.
 plot._fullLayout.xaxis={autorange:false,range:[11,14]};
 readAt++;version++;
 await refresh();await ready();
 assert.deepEqual(draws.at(-1).xaxis.range,[11,14]);
 assert.deepEqual(posts.at(-1),{range:[11,14]});
 assert.deepEqual(range,[11,14]);
 assert.equal(draws.at(-1).uirevision,revision);
 // A subsequent MCS read must keep the committed zoom.
 readAt++;version++;await refresh();await ready();
 assert.deepEqual(draws.at(-1).xaxis.range,[11,14]);
 // A user zoom event received while a redraw is in progress must not be lost.
 holdRender=true;
 const started=new Promise(resolve=>{renderStarted=resolve;});
 readAt++;version++;
 const reading=refresh();
 await started;
 plot._fullLayout.xaxis={autorange:false,range:[11.5,12.5]};
 plot.events.plotly_relayout({'xaxis.range':[11.5,12.5]});
 releaseRender();
 await reading;await ready();await ready();
 assert.deepEqual(range,[11.5,12.5]);
 assert.deepEqual(draws.at(-1).xaxis.range,[11.5,12.5]);
 // Plotly's wheel gesture temporarily updates its internal axes before
 // committing the relayout. Do not repaint while the native gesture is active.
 const nDraws=draws.length;
 plot._fullLayout._replotting=true;
 plot._fullLayout.xaxis.range=[11.6,12.4];
 readAt++;version++;await refresh();
 assert.equal(draws.length,nDraws);
 plot._fullLayout._replotting=false;
 plot.events.plotly_relayout({'xaxis.range':[11.6,12.4]});
 await ready();await ready();
 assert.deepEqual(draws.at(-1).xaxis.range,[11.6,12.4]);
 assert.deepEqual(range,[11.6,12.4]);
 // A genuinely new viewport selected by another browser still synchronizes.
 range=[7,8];version++;await refresh();await ready();
 assert.deepEqual(draws.at(-1).xaxis.range,[7,8]);
 range=null;version++;await refresh();await ready();
 assert.equal(draws.at(-1).xaxis.autorange,true);
});

test('a false-converged warm fit is retried and only the recovered fit seeds the following interval',async()=>{
 const target={ip:'192.0.2.1',port:6342},requests=[];
 let read=0;
 const monitor=createMcsMonitor({live:true,getTarget:()=>target,reader:async(_,channel)=>{
  const n=read++;return {channel,counts:[0,n*2,n*6,n*10,n*6,n*2,0],firstBinTimeNs:10000,binWidthNs:1,numberOfBins:7,
   readAt:new Date(n*30000).toISOString()};
 },fitter:async req=>{
  requests.push(req);
  const n=requests.length,bad=n===2;
  return {success:true,model:'dualExpGaussian',status:bad?4:1,uncertaintiesValid:!bad,
   params:{center:{value:n<=2?10.003:10.0032,sigma:bad?null:.0001},
    amplitude:{value:n>=3?12:9,sigma:bad?null:1},sigma:{value:.001,sigma:bad?null:.0001},
    leftSwitching:{value:.001,sigma:bad?null:.0001},rightSwitching:{value:.001,sigma:bad?null:.0001},
    fwhm:{value:.002,sigma:bad?null:.0002}},metrics:{skewness:.1,skewnessSigma:bad?null:.01}};
 }});
 await monitor.poll();await monitor.poll();await monitor.poll();
 assert.equal(requests.length,3);
 assert.equal(requests[1].initialFitState.params.amplitude.value,9);
 assert.equal(requests[2].initialFitState.params.amplitude.value,10);
 const recovered=monitor.snapshot().rate.points.at(-1).fit;
 assert.equal(recovered.attempts,2);assert.equal(recovered.seedSource,'fresh');
 assert.equal(recovered.seedEligible,true);assert.match(recovered.retryReason,/uncertainty unavailable/);
 assert.ok(Math.abs(recovered.driftNs-.2)<1e-9);
 await monitor.poll();
 assert.equal(requests[3].initialFitState.params.amplitude.value,12);
 assert.equal(requests[3].initialFitState.params.center.value,10.0032);
});

test('MCS state reads only status and settings and preserves the raw delay', async () => {
 const settings = settingsBlock(400, 2535750);
 settings.writeUInt32LE(5, 40);
 settings.writeUInt32LE(200, 36);
 settings.writeUInt32LE(4, 84);
 settings.writeDoubleLE(900, 168);
 settings.writeUInt32LE(2, 192);
 settings.write('run.mpa', 220);
 const status = statusBlock(12.5, 3);
 [100, 80, 6.5, 20].forEach((v,i) => status.writeDoubleBE(v, 12 + i*8));
 status.writeUInt32BE(17, 52);
 const mock = rangeMock(() => settings, () => status);
 const state = await readMcsState({ip:'192.0.2.10',port:6342}, mock);
 assert.deepEqual(mock.commands, [':2:0', ':T:0:']);
 assert.deepEqual(state.status, {started:3, runtimeSeconds:12.5, startEvents:18182,
  totalCounts:100, roiCounts:80, roiRate:6.5, sweeps:20, maxValue:17});
 assert.equal(state.settings.fstchan, 2535750);
 assert.equal(state.settings.acquisitionDelayNs, 16228800);
 assert.equal(state.settings.binsPerTag, 200);
 assert.equal(state.settings.sweepPreset, 900);
 assert.deepEqual(state.files, {filename:'run.mpa',saveFlags:2,autoIncrement:0});
});

test('MCS state retains usable data from incomplete replies', async () => {
 const target = {ip:'192.0.2.10',port:6342};
 const partial = await readMcsState(target, rangeMock(() => settingsBlock().subarray(0,184), () => Buffer.alloc(8)));
 assert.match(partial.statusError, /status length/);
 assert.equal(partial.settings.fstchan, 1250);
 assert.match(partial.fileError, /Incomplete/);
 const missing = await readMcsState(target, rangeMock(() => Buffer.alloc(8)));
 assert.equal(missing.status.started, 1);
 assert.match(missing.settingsError, /Incomplete/);
});

test('spectrum pans horizontal pixel scrolls and leaves wheel zoom to Plotly',()=>{
 let wheel,frame;
 const moves=[];
 const plot={
  addEventListener(name,fn,options){assert.equal(name,'wheel');assert.equal(options.capture,true);wheel=fn;},
  ownerDocument:{defaultView:{requestAnimationFrame(fn){frame=fn;}}},
  getBoundingClientRect:()=>({left:0,top:0,width:300}),
  _fullLayout:{xaxis:{_offset:50,_length:200,range:[10,20]},yaxis:{_offset:20,_length:100}}
 };
 enableSpectrumPan(plot,(fraction,range)=>moves.push([fraction,range]));
 function scroll(extra){
  let blocked=false;
  wheel({clientX:100,clientY:60,deltaMode:0,deltaX:10,deltaY:1,
   preventDefault(){blocked=true;},stopImmediatePropagation(){assert.ok(blocked);},...extra});
  return blocked;
 }
 for(const event of [{deltaY:20},{deltaX:0,deltaY:-100},{deltaMode:1},{shiftKey:true},{ctrlKey:true},{clientX:10}])
  assert.equal(scroll(event),false);
 assert.equal(scroll({}),true);
 assert.equal(scroll({}),true);
 frame();
 assert.equal(scroll({deltaX:-20}),true);
 frame();
 assert.deepEqual(moves,[[.1,[10,20]],[-.1,[10,20]]]);
 for(const deltaY of [9,11,10,-12,15])assert.equal(scroll({deltaY}),true);
 frame();
 assert.deepEqual(moves.at(-1),[.25,[10,20]]);
 assert.equal(scroll({deltaY:16}),false);
});

test('TOF overlay shares settings and scales to the largest visible peak across tags',async()=>{
 const mock=rangeMock(command=>command===':T:0:'?settingsBlock(5):
  encodeCounts(command.startsWith(':D:0:0:')?[10,2,3,4]:[1,50,2,100],true));
 const result=await readMcsSpectrum({ip:'127.0.0.1',port:6342},0,{...mock,includeBoth:true});
 const traces=[spectrumTrace(result),spectrumTrace({...result,...result.overlay})];
 assert.deepEqual(traces.map(t=>t.name),['TAG0','TAG1']);
 assert.notEqual(traces[0].line.color,traces[1].line.color);
 assert.deepEqual(spectrumCountRange(traces,traces[0].x.slice(0,2),'linear'),[0,60]);
 assert.equal(spectrumCountRange(traces,null,'log')[1],Math.log10(120));
});

test('switching analysis TAG keeps both cached histograms and zoom during refresh',async()=>{
 const mock=rangeMock(command=>command===':T:0:'?settingsBlock(5):
  encodeCounts(command.startsWith(':D:0:0:')?[10,2,3,4]:[1,50,2,100],true));
 const monitor=createMcsMonitor({live:true,getTarget:()=>({ip:'127.0.0.1',port:6342}),
  reader:(target,channel)=>readMcsSpectrum(target,channel,{...mock,includeBoth:true})});
 await monitor.poll();
 const before=monitor.select({range:[8,8.002],roi:[8,8.001]});
 const switched=monitor.select({channel:1});
 assert.ok(switched.reading);
 assert.deepEqual(switched.range,before.range);
 assert.deepEqual(switched.roi,[8,8.001]);
 assert.equal(switched.spectrum.channel,1);
 assert.deepEqual(switched.spectrum.counts,[1,50,2,100]);
 assert.deepEqual(switched.spectrum.overlay.counts,[10,2,3,4]);
 assert.deepEqual(monitor.select({channel:0}).spectrum,before.spectrum);
 monitor.stop();
});

test('fixed Analyze follows dominant counts until explicitly pinned, even to the current TAG',async()=>{
 let counts=[[9,0],[1,100]];
 const monitor=createMcsMonitor({live:true,getTarget:()=>({ip:'192.0.2.1',port:6342}),
  reader:async(_,channel)=>({channel,counts:counts[channel],numberOfBins:2,firstBinTimeNs:0,
   binWidthNs:1000,readAt:new Date().toISOString(),overlay:{channel:1-channel,counts:counts[1-channel]}})});
 await monitor.poll();
 assert.equal(monitor.snapshot().spectrum.channel,1);
 assert.equal(monitor.select({range:[0,.5]}).channel,1); // exactly 90%
 counts=[[10,0],[1,100]];
 await monitor.poll();
 assert.equal(monitor.snapshot().channel,0);
 assert.equal(monitor.select({roi:[.5,1]}).channel,1);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(monitor.select({channel:1}).autoTag,false);
 monitor.select({roi:null});
 await monitor.poll();
 assert.equal(monitor.snapshot().channel,1);
 assert.equal(monitor.select({channel:'auto'}).channel,0);
 await new Promise(resolve=>setImmediate(resolve));
 counts=[[null,1],[100,100]];
 await monitor.poll();
 assert.equal(monitor.select({range:null}).channel,0);
 assert.equal(monitor.snapshot().autoTag,true);
});

test('scan reads packed sweep counts and only the selected TAG interval',async()=>{
 const target={ip:'192.0.2.1',port:6342};
 const data=settingsBlock(10000);
 data.write('scan.mpa',220);
 const status=statusBlock(12.345);
 status.writeDoubleBE(2**40+123,36);
 const {connect,commands}=rangeMock(command=>command===':T:0:'?data:encodeCounts([7,8,9]),()=>status);
 const sample=await readScanStatus(target,connect);
 assert.equal(sample.sweeps,2**40+123);
 assert.equal(sample.runtimeMs,12345);
 status.writeDoubleBE(3,44);
 assert.equal((await readScanStatus(target,connect)).running,false);
 const settings=await readScanSettings(target,connect);
 assert.equal(settings.filename,'scan.mpa');
 const roi=[2345,2347].map(i=>(settings.firstBinTimeNs+i*settings.binWidthNs)/1000);
 const bins=await readScanRoi(target,1,roi,settings,connect);
 assert.deepEqual(bins.counts,[7,8,9]);
 assert.equal(commands.at(-1),':D:0:1:2345:3');
});

test('Temperature history falls back once on missing data or transport failure, scans request latest directly',async()=>{
 const target={ip:'192.0.2.1',port:5001};
 const latest={temperatureC:23,temperatureSigmaC:0};
 const valid=Buffer.alloc(8), missing=Buffer.alloc(8);
 valid.writeFloatBE(23);
 missing.writeFloatBE(NaN);
 const requests=[];
 let replies;
 const options={connect(){
  const socket=new EventEmitter();
  socket.destroy=()=>{};
  socket.write=request=>{
   requests.push([Number(request.readBigUInt64BE(1)),Number(request.readBigUInt64BE(9))]);
   const reply=replies.shift();
   if(reply)socket.emit('data',reply);
   socket.emit('close');
  };
  queueMicrotask(()=>socket.emit('connect'));
  return socket;
 }};
 function checkLatest(){
  const [start,end]=requests.pop();
  assert.equal(start,end);
  assert.ok(start>Date.now()/1000);
  assert.equal(requests.length,0);
 }
 for(const first of [valid,missing,null]){
  replies=[first,valid];
  assert.deepEqual(await readTemperatureWithFallback(target,1000,31000,options),latest);
  assert.deepEqual(requests.shift(),[1,31]);
  if(first!==valid)checkLatest();
  else assert.equal(requests.length,0);
 }
 replies=[missing,missing];
 assert.equal(await readTemperatureWithFallback(target,1000,31000,options),null);
 assert.deepEqual(requests.shift(),[1,31]);
 checkLatest();
 replies=[valid];
 const scan=liveScanDevices({}, {}, {target,prefs:{temperatureMonitorIP:target.ip},
  temperatureReader:address=>readLatestTemperature(address,options)});
 assert.deepEqual(await scan.temperature(),latest);
 checkLatest();
});
