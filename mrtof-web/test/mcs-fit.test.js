import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prepareMcsFit,runMcsFit,fitMcsResidual} from '../mcs-fit.js';
import {createApp} from '../server.js';
import {createMcsMonitor} from '../mcs-monitor.js';
import models from '../native/fit-models.cjs';
import {createMcsFitUI,roiShape,fitTrace,fitMetricText,fitPanelGeometry} from '../public/mcs-fit-ui.js';
import {initializeMcsPlot} from '../public/mcs-spectrum.js';

const center=28490.084, sigma=.08, firstBinTimeNs=(center-.8)*1000, binWidthNs=8;
const target={ip:'192.0.2.4',port:6342};
function state(model='gaussianConstant') {
 const counts=Array.from({length:201},(_,i)=>{
  const d=(i-100)*.008, s2=sigma*sigma;
  if(model==='exponentialGaussianHybrid')return 2*s2+.05*d>0?220*Math.exp(-d*d/(2*s2+.05*d)):0;
  if(model==='dualExpGaussian')return 220*Math.exp(d<-.07?.07*(.07+2*d)/(2*s2):d>.1?.1*(.1-2*d)/(2*s2):-d*d/(2*s2));
  return 2+220*Math.exp(-d*d/(2*s2));
 });
 return {target,channel:0,spectrum:{channel:0,firstBinTimeNs,binWidthNs,counts,numberOfBins:201,readAt:'2026-12-09T01:00:00Z'}};
}
const request=(s,model='gaussianConstant')=>({channel:s.channel,target:s.target,readAt:s.spectrum.readAt,roi:[center-.81,center+.81],model});
const built=existsSync(new URL('../build/Release/fitaddon.node',import.meta.url));

test('MCS ROI extraction preserves absolute TOF, zero bins and original spacing, rejects gaps and stale data',()=>{
 const s=state();s.spectrum.counts[0]=0;
 const input=request(s);
 const prepared=prepareMcsFit(s,input);
 assert.equal(prepared.points.length,201);
 assert.equal(prepareMcsFit(s,{...input,model:undefined}).model,'dualExpGaussian');
 assert.equal(prepared.points[0].y,0);
 assert.equal(prepared.points[0].x,firstBinTimeNs/1000);
 assert.equal(prepared.points[100].plotX,center);
 assert.throws(()=>prepareMcsFit(s,{...input,readAt:'old'}),/changed/);
 assert.throws(()=>prepareMcsFit(s,{...input,channel:1}),/changed/);
 assert.throws(()=>prepareMcsFit(s,{...input,model:'bad'}),/Unknown/);
 assert.throws(()=>prepareMcsFit(s,{...input,roi:[center,center+.008]}),/six bins/);
 s.spectrum.counts[10]=null;
 assert.throws(()=>prepareMcsFit(s,input),/unread/);
 assert.throws(()=>prepareMcsFit({...s,error:'stale'},input),/No current/);
});

for(const model of ['gaussianConstant','exponentialGaussianHybrid','dualExpGaussian'])
 test('MPFIT recovers '+model+' from MCS data in a worker',{skip:!built},async()=>{
  const s=state(model),fit=await runMcsFit(prepareMcsFit(s,request(s,model)));
  assert.ok(Math.abs(fit.params.center.value-center)<1e-6);
  assert.ok(Math.abs(fit.params.sigma.value-sigma)<1e-6);
  assert.equal(fit.uncertaintiesValid,true);
  assert.equal(fit.fitCurve.length,400);
  assert.equal(fitTrace(fit).x.length,400);
 });

test('fit API requires token, fits cached data without hardware reads',{skip:!built},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mcs-fit-test-'));
 try{
  const settingsFile=join(dir,'settings.json');
  await writeFile(settingsFile,JSON.stringify({devicePreferences:{mcsIP:target.ip,mcsPort:String(target.port)}}));
  let calls=0;
  const s=state();
  const server=createApp({live:true,settingsFile,mcsReader:async()=>{calls++;return s.spectrum;}});
  async function send(url,token,body){
   const out={};
   const req={method:body===undefined?'GET':'POST',url,headers:{host:'localhost','x-mrtof-token':token,'content-type':'application/json'},async *[Symbol.asyncIterator](){yield JSON.stringify(body);}};
   await server.listeners('request')[0](req,{writeHead(status){out.status=status;},end(data){out.data=JSON.parse(data);}});
   return out;
  }
  const {data:{token}}=await send('/api/session');
  assert.equal((await send('/api/mcs/fit',undefined,request(s))).status,403);
  assert.equal((await send('/api/mcs/fit',token,request(s))).status,400);
  await send('/api/mcs/spectrum',token,{readNow:true});
  await new Promise(resolve=>setImmediate(resolve));
  const before=(await send('/api/mcs/spectrum',token)).data;
  const out=await send('/api/mcs/fit',token,request(s));
  assert.equal(out.status,200);
  assert.ok(Math.abs(out.data.params.center.value-center)<1e-6);
  assert.equal(calls,1);
  const after=(await send('/api/mcs/spectrum',token)).data;
  assert.deepEqual({roi:after.roi,range:after.range,rate:after.rate},
   {roi:before.roi,range:before.range,rate:before.rate});
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('DEG-only direct fit panel, Refit and conditional clear menu',()=>{
 const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
 assert.doesNotMatch(html,/id="mcsFitDialog"|id="mcsFitModel"/);
 assert.match(html,/<button id="mcsRefit"[^>]*>Refit<\/button>/);
 assert.match(html,/<button id="mcsFitHandle"/);
 assert.match(html,/<button id="mcsClearFit"[^>]*hidden>Clear Fit<\/button>/);
 assert.match(html,/<button id="mcsDetachSpectrum"[^>]*>Detach plot<\/button>/);
 const popup=readFileSync(new URL('../public/spectrum.html',import.meta.url),'utf8');
 assert.match(popup,/id="mcsSpectrumPlot"/);
 assert.doesNotMatch(popup,/id="mcsRatePlot"|id="mcsDetachSpectrum"|id="mcsSpectrumChannel"/);
 const fitMarkup=page=>page.match(/<div id="mcsFitPanel"[\s\S]*?(?=\s*<div id="mcsFitMenu")/)[0].replace(/\s+/g,' ');
 assert.equal(fitMarkup(popup),fitMarkup(html));
});

test('DEG true FWHM, MRP and non-Gaussian excess area agree with independent integration',async()=>{
 const p={center:0,amplitude:1,sigma:1,leftSwitching:.8,rightSwitching:1.5};
 const dx=.001;
 let excess=0,total=0;
 for(let x=-60;x<=60;x+=dx){
  const y=models.evaluate('dualExpGaussian',x,p);
  total+=y*dx;excess+=(y-Math.exp(-x*x/2))*dx;
 }
 assert.ok(Math.abs(models.degNonGaussianFraction(p)-excess/total)<1e-8);
 assert.equal(models.degNonGaussianFraction({...p,leftSwitching:30,rightSwitching:30}),0);
 assert.ok(models.degNonGaussianFraction({...p,leftSwitching:.05,rightSwitching:.05})>.9);
 assert.equal(models.degNonGaussianFraction({...p,leftSwitching:0}),null);
 if(built){
  const s=state('dualExpGaussian'),r=await runMcsFit(prepareMcsFit(s,request(s,'dualExpGaussian')));
  const half=t=>t>=sigma*Math.sqrt(2*Math.LN2)?sigma*Math.sqrt(2*Math.LN2):sigma*sigma*Math.LN2/t+t/2;
  const expected=half(.07)+half(.1);
  assert.ok(Math.abs(r.params.fwhm.value-expected)<1e-6);
  assert.ok(Math.abs(r.metrics.mrp-center/(2*expected))<1);
  const tenth=t=>t/2+sigma*sigma*Math.log(10)/t;
  assert.ok(Math.abs(r.metrics.fwtm-tenth(.07)-tenth(.1))<1e-6);
  assert.ok(r.metrics.fwtmSigma>0&&r.metrics.mrpTenthSigma>0);
  assert.ok(Math.abs(r.metrics.mrpTenth-center/(2*r.metrics.fwtm))<1);
  // Independent analytic derivative of each DEG half-width.
  const p=Object.fromEntries(Object.entries(r.params).map(([k,v])=>[k,v.value]));
  const w=p.fwhm,k=Math.sqrt(2*Math.LN2);
  const dSigma=t=>t>=k*p.sigma?k:2*p.sigma*Math.LN2/t;
  const dTail=t=>t>=k*p.sigma?0:.5-p.sigma*p.sigma*Math.LN2/(t*t);
  const sensitivities={center:1/(2*w),amplitude:0,sigma:dSigma(p.leftSwitching)+dSigma(p.rightSwitching),
   leftSwitching:dTail(p.leftSwitching),rightSwitching:dTail(p.rightSwitching)};
  const g=r.covarianceOrder.map(key=>key==='center'?sensitivities.center:-p.center/(2*w*w)*sensitivities[key]);
  const expectedSigma=Math.sqrt(g.reduce((sum,v,i)=>sum+g.reduce((row,u,j)=>row+v*r.covariance[i][j]*u,0),0));
  assert.ok(r.metrics.mrpSigma>0);
  assert.ok(Math.abs(r.metrics.mrpSigma/expectedSigma-1)<1e-6);
  assert.ok(Math.abs(r.metrics.skewness-models.degNonGaussianFraction({sigma,leftSwitching:.07,rightSwitching:.1}))<1e-6);
  assert.ok(Number.isFinite(r.metrics.skewnessSigma)&&r.metrics.skewnessSigma>0);
  assert.match(fitMetricText(r).center,/\(\d+\)$/);
  assert.match(fitMetricText(r).skewness,/%$/);
 }
});

test('fit panel stays within one quarter of the actual axis area',()=>{
 for(const w of [90,160,350,700,1500])for(const h of [20,40,100,169,400]){
  for(const roiPixel of [0,w]){
   const g=fitPanelGeometry(w,h,roiPixel);
   assert.ok(g.width*g.height<=w*h/4+1e-7);
   assert.ok(g.x>=0&&g.y>=0&&g.x+g.width<=w&&g.y+g.height<=h);
  }
 }
});

function spectrumElements(){
 function element(){
  return {events:{},style:{},hidden:true,addEventListener(name,fn){this.events[name]=fn;},
   focus(){},contains(){return false;},getBoundingClientRect(){return {left:0,top:0,width:500,height:200};}};
 }
 const plot=element(),doc=element();plot.ownerDocument=doc;
 doc.createElement=()=>({...element(),remove(){}});
 plot.appendChild=()=>{};plot.setPointerCapture=()=>{};plot.hasPointerCapture=()=>true;plot.releasePointerCapture=()=>{};
 plot._fullLayout={xaxis:{_offset:20,_length:400,p2d:x=>x/100+100,d2p:x=>(x-100)*100},yaxis:{_offset:10,_length:150}};
 const menu=element();menu.parentElement=plot;menu.offsetWidth=120;menu.offsetHeight=60;
 const clearButton=element(),clearFitButton=element(),fitButton=element(),panel=element(),closePanelButton=element(),handle=element(),
  refitButton=element(),panelStatus=element(),metricList=element(),metricFields={center:{},fwhm:{},mrp:{},skewness:{}};
 panel.parentElement=plot;
 panel.getBoundingClientRect=()=>({width:140});
 let captured=null;
 handle.setPointerCapture=id=>{captured=id;};
 handle.hasPointerCapture=id=>captured===id;
 handle.releasePointerCapture=()=>{captured=null;};
 plot.on=(name,fn)=>{plot.events[name]=fn;};
 return {plot,menu,clearButton,clearFitButton,fitButton,panel,closePanelButton,handle,refitButton,panelStatus,metricList,metricFields,
  get captured(){return captured;}};
}
const fixture={modelName:'Dual exponential Gaussian (DEG)',model:'dualExpGaussian',params:{center:{value:102,sigma:.001},fwhm:{value:.1,sigma:.01}},metrics:{mrp:510,skewness:.125},fitCurve:[{x:102,y:10}]};
function event(x,ctrlKey=true){return {clientX:x,clientY:30,ctrlKey,button:0,pointerId:1,preventDefault(){},stopImmediatePropagation(){}};}

test('Expand ROI uses one plain drag, preserves the old interval and supports Escape',()=>{
 const elements=spectrumElements(),{plot}=elements,expandButton={events:{},addEventListener:plot.addEventListener};
 const changes=[];
 const ui=createMcsFitUI({...elements,expandButton,onRoiChange:(...args)=>changes.push(args),redraw(){}});
 ui.update(state());
 plot.events.contextmenu(event(120,false));
 assert.equal(expandButton.disabled,true);
 ui.update({...state(),roi:[101,102]});
 plot.events.contextmenu(event(120,false));
 assert.equal(expandButton.disabled,false);
 expandButton.events.click();
 let blocked=0;
 const ctrl={...event(80),stopImmediatePropagation(){blocked++;}};
 plot.events.pointerdown(ctrl);
 plot.events.mousedown(ctrl);
 plot.events.pointermove(event(390));
 plot.events.pointerup(event(390));
 assert.equal(blocked,2);
 assert.deepEqual(changes,[]);
 assert.deepEqual(ui.roi,[101,102]);
 plot.events.pointerdown(event(370,false));
 plot.events.pointerup(event(170,false));
 assert.deepEqual(changes,[[[101,103.5],[101,102]]]);
 plot.events.pointerdown(event(120,false));plot.events.pointerup(event(220,false));
 assert.deepEqual(ui.roi,[101,103.5]);
 expandButton.events.click();
 plot.events.pointerdown(event(80,false));
 plot.ownerDocument.events.keydown({...event(80,false),key:'Escape'});
 plot.events.pointerup(event(220,false));
 assert.equal(changes.length,1);
 expandButton.events.click();
 plot.events.pointerdown(event(80,false));plot.events.pointerup(event(120,false));
 assert.deepEqual(changes[1],[[100.6,103.5],[101,103.5]]);
});

test('only the fixed simulated plot accepts a scan ROI without spectrum data',()=>{
 for(const [mode,localRoi,expected] of [['simulation',false,[101,103]],['simulation',true,null],['live',false,null]]){
  const elements=spectrumElements(),{plot}=elements;
  const ui=createMcsFitUI({...elements,localRoi,redraw(){}});
  ui.update({...state(),mode,spectrum:null,roi:null});
  plot.events.pointerdown(event(120));
  plot.events.pointerup(event(320));
  assert.deepEqual(ui.roi,expected);
 }
});

test('ROI drag blocks wheel zoom in either direction until release or cancellation',()=>{
 const elements=spectrumElements(),{plot}=elements;
 const ui=createMcsFitUI({...elements,redraw(){}});
 ui.update(state());
 function wheel(deltaY,blocked){
  let prevented=false,stopped=false;
  plot.events.wheel({...event(200,false),deltaY,
   preventDefault(){prevented=true;},stopImmediatePropagation(){stopped=true;}});
  assert.equal(prevented,blocked);
  assert.equal(stopped,blocked);
 }
 wheel(20,false);
 plot.events.pointerdown(event(120));
 wheel(20,true);
 wheel(-20,true);
 plot.events.pointerup(event(320));
 assert.deepEqual(ui.roi,[101,103]);
 wheel(-20,false);
 plot.events.pointerdown(event(220));
 plot.events.pointercancel(event(320));
 wheel(20,false);
 assert.deepEqual(ui.roi,[101,103]);
});

test('Ctrl-drag, direct DEG fit, Refit, clear fit and cumulative refresh manage one overlay',async()=>{
 const elements=spectrumElements();
 const {plot,menu,clearButton,clearFitButton,fitButton,panel,closePanelButton,handle,refitButton,metricList,metricFields,panelStatus}=elements;
 let redraws=0,inputs=[],roiChanges=[],rejectFit=false,pending;
 const ui=createMcsFitUI({...elements,
  onRoiChange:roi=>roiChanges.push(roi),redraw(){redraws++;},requestFit:async input=>{inputs.push(input);if(rejectFit)throw Error('Fit failed');if(pending)return pending;return fixture;}});
 const s=state();ui.update(s);
 plot.events.pointerdown(event(320,false));plot.events.pointerup(event(120,false));
 assert.equal(ui.roi,null);
 plot.events.pointerdown(event(320));plot.events.pointermove(event(120));plot.events.pointerup(event(120));
 assert.deepEqual(ui.roi,[101,103]);assert.equal(roiShape(ui.roi).x0,101);assert.deepEqual(roiChanges,[[101,103]]);
 plot.events.contextmenu(event(120,false));assert.equal(menu.hidden,false);assert.equal(fitButton.disabled,false);
 assert.equal(clearFitButton.hidden,true);assert.equal(panel.hidden,true);
 await fitButton.events.click();assert.deepEqual(inputs[0].roi,[101,103]);assert.equal(inputs[0].model,'dualExpGaussian');assert.equal(ui.result,fixture);
 assert.equal(clearFitButton.hidden,false);assert.equal(panel.hidden,false);assert.equal(metricList.hidden,false);
 assert.equal(metricFields.skewness.textContent,'12.50%');assert.equal(metricFields.mrp.textContent,'510');
 const dragEvent=(x,y)=>({...event(x,false),clientY:y});
 const originalLeft=parseFloat(panel.style.left),originalTop=parseFloat(panel.style.top);
 const panelWidth=parseFloat(panel.style.width),panelHeight=parseFloat(panel.style.height);
 assert.equal(panelWidth,140);
 handle.events.pointerdown(dragEvent(originalLeft+50,originalTop+6));
 assert.equal(elements.captured,1);
 handle.events.pointermove(dragEvent(originalLeft+100,originalTop+26));
 assert.equal(parseFloat(panel.style.left),originalLeft+50);
 assert.equal(parseFloat(panel.style.top),originalTop+20);
 handle.events.pointermove(dragEvent(10000,10000));
 assert.ok(Math.abs(parseFloat(panel.style.left)+panelWidth-(20+400-3))<1e-8);
 assert.ok(Math.abs(parseFloat(panel.style.top)+panelHeight-(10+150-3))<1e-8);
 handle.events.pointerup(dragEvent(10000,10000));assert.equal(elements.captured,null);
 const rightLeft=parseFloat(panel.style.left);
 handle.events.keydown({...event(0,false),key:'ArrowLeft'});
 assert.ok(Math.abs(parseFloat(panel.style.left)-(rightLeft-10))<1e-8);
 const movedPosition=[panel.style.left,panel.style.top];
 ui.update({...s,roi:[101,103],spectrum:{...s.spectrum,readAt:'new'}});
 assert.deepEqual(ui.roi,[101,103]);assert.equal(ui.result,fixture);assert.equal(ui.earlierRead,true);
 assert.match(panel.title,/earlier spectrum read/);
 assert.deepEqual([panel.style.left,panel.style.top],movedPosition);
 closePanelButton.events.click();
 ui.update({...s,roi:[101,103],spectrum:{...s.spectrum,readAt:'new'}});
 assert.equal(panel.hidden,true);assert.equal(ui.result,fixture);
 const retry=fitButton.events.click();assert.equal(ui.result,null);assert.equal(refitButton.disabled,true);
 await retry;assert.equal(ui.result,fixture);assert.equal(inputs.at(-1).readAt,'new');assert.equal(ui.earlierRead,false);
 assert.equal(panel.hidden,false);
 assert.deepEqual([panel.style.left,panel.style.top],movedPosition);
 plot.events.contextmenu(event(120,false));assert.equal(clearFitButton.hidden,false);
 clearFitButton.events.click();assert.equal(ui.result,null);assert.deepEqual(ui.roi,[101,103]);assert.equal(panel.hidden,true);
 plot.events.contextmenu(event(120,false));assert.equal(clearFitButton.hidden,true);
 await fitButton.events.click();assert.equal(ui.result,fixture);
 rejectFit=true;const failure=refitButton.events.click();assert.equal(ui.result,null,'rerunning clears old curve before result arrives');
 await failure;assert.equal(ui.result,null);assert.match(panelStatus.textContent,/Fit failed/);
 rejectFit=false;await refitButton.events.click();assert.equal(ui.result,fixture);
 plot.events.pointerdown(event(220));plot.events.pointerup(event(320));
 assert.deepEqual(ui.roi,[102,103]);assert.equal(ui.result,null,'changing ROI clears old curve');
 let resolve;pending=new Promise(r=>{resolve=r;});
 const late=fitButton.events.click();
 plot.events.pointerdown(event(120));plot.events.pointerup(event(220));
 resolve(fixture);await late;assert.equal(ui.result,null,'a late result cannot restore a previous ROI fit');assert.equal(panel.hidden,true);
 pending=null;await fitButton.events.click();
 assert.equal(ui.result,fixture);
 clearButton.events.click();assert.equal(ui.roi,null);assert.equal(ui.result,null);assert.equal(panel.hidden,true);
 assert.deepEqual(roiChanges,[[101,103],[102,103],[101,102],null]);
 // A server-side ROI change (e.g. another browser) must not be re-posted.
 ui.update({...s,roi:[101,103]});assert.deepEqual(ui.roi,[101,103]);
 ui.update({...s,roi:[101,103],spectrum:null});assert.deepEqual(ui.roi,[101,103]);
 ui.update({...s,roi:null});assert.equal(ui.roi,null);assert.equal(roiChanges.length,4);
 assert.ok(redraws>=3);
});

test('detached spectrum fits and zooms locally while following the cached spectrum',async()=>{
 const main=spectrumElements(),popup=spectrumElements(),detachButton={events:{},focus(){},
  addEventListener(name,fn){this.events[name]=fn;}};
 const opened=[],posts=[];
 const scaleButton={...detachButton,events:{}},modeButton={...detachButton,events:{}};
 main.plot.ownerDocument.defaultView={open(...args){opened.push(args);return {focus(){}};}};
 let cached={...state(),version:1,roi:[100,101],range:[100,104]};
 const fetcher=async(url,options)=>{
  if(options.method==='POST')posts.push([url,JSON.parse(options.body)]);
  const data=url==='/api/session'?{token:'test'}:url==='/api/mcs/fit'?fixture:cached;
  return {ok:true,json:async()=>data};
 };
 const ready=()=>new Promise(resolve=>setImmediate(resolve));
 const config={fetcher,schedule(){},plotly:{async react(plot,data,layout){Object.assign(plot,{data,layout});}}};
 const mainView=initializeMcsPlot({...config,plot:main.plot,status:{},selector:{addEventListener(){}},
  fitControls:{...main,detachButton}});
 const popupView=initializeMcsPlot({...config,plot:popup.plot,status:{},detachedSpectrum:true,
  fitControls:{...popup,scaleButton,modeButton}});
 await ready();
 main.plot.events.contextmenu(event(120,false));
 assert.equal(main.menu.hidden,false);
 detachButton.events.click();
 assert.equal(main.menu.hidden,true);
 assert.deepEqual(opened,[['/spectrum.html','mrtof-spectrum','popup,width=900,height=540']]);
 assert.equal(popup.plot.layout.shapes.length,0);
 assert.equal(popup.plot.layout.xaxis.autorange,true);
 popup.plot.events.contextmenu(event(120,false));
 assert.equal(scaleButton.textContent,'Log scale');
 scaleButton.events.click();
 await ready();
 assert.equal(popup.menu.hidden,true);
 assert.equal(popup.plot.layout.yaxis.type,'log');
 assert.equal(main.plot.layout.yaxis.type,'linear');
 popup.plot.events.pointerdown(event(120));popup.plot.events.pointerup(event(320));
 await ready();
 assert.deepEqual(popup.plot.layout.shapes.map(({x0,x1})=>[x0,x1]),[[101,103]]);
 assert.deepEqual(main.plot.layout.shapes.map(({x0,x1})=>[x0,x1]),[[100,101]]);
 popup.plot.events.plotly_relayout({'xaxis.range':[101,104]});
 await popup.fitButton.events.click();
 await ready();
 assert.equal(popup.plot.data.length,2);
 assert.equal(main.plot.data.length,1);
 assert.deepEqual(posts.map(([url,body])=>[url,body.roi]),[['/api/mcs/fit',[101,103]]]);

 cached={...cached,version:2,roi:[102,104],range:[100,105]};
 await Promise.all([mainView.refresh(),popupView.refresh()]);
 assert.deepEqual(popup.plot.layout.xaxis.range,[101,104]);
 assert.equal(popup.plot.layout.yaxis.type,'log');
 popup.plot.events.contextmenu(event(120,false));
 assert.equal(modeButton.textContent,'Point mode');
 modeButton.events.click();
 await ready();
 assert.equal(popup.menu.hidden,true);
 assert.equal(popup.plot.data[0].mode,'markers');
 assert.equal(popup.plot.data[1].mode,'lines');
 assert.equal(main.plot.data[0].mode,'lines');
 assert.deepEqual(popup.plot.layout.xaxis.range,[101,104]);
 assert.equal(popup.plot.layout.yaxis.type,'log');
 popup.plot.events.contextmenu(event(120,false));
 assert.equal(modeButton.textContent,'Line mode');
 modeButton.events.click();
 await ready();
 assert.equal(popup.plot.data[0].mode,'lines');
 assert.equal(popup.plot.data[0].error_y,undefined);
 popup.plot.events.contextmenu(event(120,false));
 assert.equal(scaleButton.textContent,'Linear scale');
 scaleButton.events.click();
 await ready();
 assert.equal(popup.plot.layout.yaxis.type,'linear');
 assert.deepEqual(popup.plot.layout.xaxis.range,[101,104]);
 assert.deepEqual(popup.plot.layout.shapes.map(({x0,x1})=>[x0,x1]),[[101,103]]);
 assert.equal(popup.plot.data.length,2);
 assert.deepEqual(main.plot.layout.shapes.map(({x0,x1})=>[x0,x1]),[[102,104]]);
 popup.clearButton.events.click();
 await ready();
 assert.equal(popup.plot.layout.shapes.length,0);
 assert.equal(popup.plot.data.length,1);
 assert.equal(posts.length,1);
});

test('live monitor fits cumulative spectrum differences using the actual MPFIT worker',{skip:!built},async()=>{
 const first=state('dualExpGaussian').spectrum;
 const cumulative=first.counts.map(()=>5);
 let i=0;
 const monitor=createMcsMonitor({live:true,getTarget:()=>target,reader:async(_,channel)=>{
  const n=i++;
  if(n>0)for(let j=0;j<cumulative.length;j++){
   // Each read adds another peak. The second interval shifts by one bin.
   cumulative[j]+=first.counts[j-(n-1)]??0;
  }
  return {...first,channel,counts:[...cumulative],runtimeMs:30000*(n+1),readAt:new Date(n*30000).toISOString()};
 }});
 await monitor.poll();await monitor.poll();await monitor.poll();
 const points=monitor.snapshot().rate.points;
 assert.equal(points[0].fit,undefined);
 assert.ok(points[1].fit,points[1].fitError);
 assert.ok(points[2].fit,points[2].fitError);
 assert.ok(Math.abs(points[1].fit.centerUs-center)<1e-6);
 assert.ok(Math.abs(points[2].fit.driftNs-8)<.01);
 assert.ok(points[2].fit.driftSigmaNs>0);
 assert.ok(points[2].fit.fwhmSigmaNs>0);
 assert.ok(Math.abs(points[2].fit.mrp-points[2].fit.centerUs*1000/(2*points[2].fit.fwhmNs))<1e-6);
 assert.ok(points[2].fit.mrpSigma>0);
 assert.ok(points[2].fit.skewnessSigma>0);
 assert.ok(Math.abs(points[2].fit.skewness-points[1].fit.skewness)<1e-4);
});

test('floating fit center uses the rate meter uncertainty notation in microseconds',()=>{
 const result={params:{center:{value:100,sigma:5.1},fwhm:{value:.1}}};
 assert.equal(fitMetricText(result).center,'100.0(5.1)');
 result.params.center.sigma=.51;
 assert.equal(fitMetricText(result).center,'100.00(51)');
 result.params.center={value:28490.084123,sigma:.0012};
 assert.equal(fitMetricText(result).center,'28490.0841(12)');
 result.params.center.sigma=null;
 assert.equal(fitMetricText(result).center,'28490.084123(?)');
});

test('actual MPFIT false convergence at a narrow off-peak warm start recovers with fresh estimates',{skip:!built},async()=>{
 const truth={center:28490.084,sigma:.008,amplitude:150,leftSwitching:.007,rightSwitching:.01};
 const counts=Array.from({length:201},(_,i)=>models.evaluate('dualExpGaussian',truth.center+(i-100)*.001,truth));
 const spectrum={counts,firstBinTimeNs:(truth.center-.1)*1000,binWidthNs:1,channel:0,readAt:'test'};
 const fresh=prepareMcsFit({spectrum,channel:0,target},{readAt:'test',channel:0,target,roi:[truth.center-.1,truth.center+.1]});
 const bad=Object.fromEntries(Object.entries({...truth,center:truth.center+.055,sigma:1e-6,amplitude:0})
  .map(([key,value])=>[key,{value}]));
 const stuck=await runMcsFit({...fresh,initialFitState:{params:bad}});
 assert.equal(stuck.uncertaintiesValid,false);
 assert.ok(Math.abs(stuck.params.center.value-bad.center.value)<1e-8);
 const outcome=await fitMcsResidual(fresh,bad);
 assert.equal(outcome.attempts,2);assert.equal(outcome.seedSource,'fresh');
 assert.equal(outcome.seedEligible,true);
 assert.ok(Math.abs(outcome.result.params.center.value-truth.center)<1e-7);
 assert.ok(outcome.result.params.center.sigma>0);
 assert.ok(Math.abs(outcome.result.params.sigma.value-truth.sigma)<1e-7);
 assert.notEqual(fresh.initialFitState.params.sigma.value,bad.sigma.value);
});

test('a stationary warm center on shifted data triggers an independent fit, even with reported covariance',async()=>{
 const s=state('dualExpGaussian'),fresh=prepareMcsFit(s,request(s,'dualExpGaussian'));
 const staleCenter=fresh.initialFitState.params.center.value-.03;
 const previous={center:{value:staleCenter}};
 let calls=0;
 const result=(value)=>({success:true,model:'dualExpGaussian',uncertaintiesValid:true,
  params:{center:{value,sigma:.001},fwhm:{value:.2,sigma:.01}}});
 const recovered=await fitMcsResidual(fresh,previous,async req=>{
  calls++;return result(req.initialFitState.params.center.value);
 });
 assert.equal(calls,2);assert.equal(recovered.seedSource,'fresh');
 assert.equal(recovered.result.params.center.value,fresh.initialFitState.params.center.value);
 assert.match(recovered.retryReason,/center unchanged/);
 calls=0;
 const unresolved=await fitMcsResidual(fresh,previous,async req=>{
  if(++calls===2)throw Error('fresh failed');
  return result(req.initialFitState.params.center.value);
 });
 assert.equal(unresolved.seedEligible,false);
 assert.match(unresolved.retryReason,/fresh failed/);
});
