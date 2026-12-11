import {createMcsFitUI,roiShape,fitTrace,formatMeasurement as rateHoverValue} from './mcs-fit-ui.js';
export {rateHoverValue};

// This module remains independent of the selected control tab.

export function spectrumTrace({channel, counts, firstBinTimeNs, binWidthNs}) {
 return {
  name: 'TAG' + channel,
  type: 'scatter', mode: 'lines', connectgaps: false,
  x: counts.map((_, index) => (firstBinTimeNs + index * binWidthNs) / 1000),
  y: counts,
  line: {color: '#245b9c', width: 1, shape: 'hv'},
  hovertemplate: '%{x:.6f} µs<br>%{y:,d} counts<extra></extra>',
 };
}

const leftMetrics={
 rate:{name:'Rate',title:'Events/s',unit:'events/s',get:p=>p.rate,error:p=>p.rateSigma},
 temperature:{name:'Temperature',title:'Temperature [°C]',unit:'°C',get:p=>p.temperatureC,error:p=>p.temperatureSigmaC},
};
const rightMetrics={
 centroid:{name:'Centroid Drift',title:'Centroid Δt [ns]',unit:'ns',get:p=>p.driftNs,error:p=>p.driftSigmaNs},
 fit:{name:'Fit Drift',title:'Fit Δt [ns]',unit:'ns',get:p=>p.fit?.driftNs,error:p=>p.fit?.driftSigmaNs},
 skewness:{name:'Skewness',title:'Skewness [%]',unit:'%',get:p=>Number.isFinite(p.fit?.skewness)?100*p.fit.skewness:null,error:p=>Number.isFinite(p.fit?.skewnessSigma)?100*p.fit.skewnessSigma:null},
 fwhm:{name:'FWHM',title:'FWHM [ns]',unit:'ns',get:p=>p.fit?.fwhmNs,error:p=>p.fit?.fwhmSigmaNs},
 mrp:{name:'MRP',title:'MRP',unit:'',get:p=>p.fit?.mrp,error:p=>p.fit?.mrpSigma},
};
const finiteOrNull=value=>Number.isFinite(value)?value:null;

// Use the real plot axes (including their offsets after responsive resizing),
// not a percentage of the outer container or a guess based on tick labels.
export function rateContextRegion(plot,event) {
 const {xaxis,yaxis}=plot._fullLayout??{};
 if(!xaxis||!yaxis)return null;
 const rect=plot.getBoundingClientRect(),x=event.clientX-rect.left,y=event.clientY-rect.top;
 if(x<0||x>rect.width||y<yaxis._offset||y>yaxis._offset+yaxis._length)return null;
 if(x<xaxis._offset)return 'left';
 if(x>xaxis._offset+xaxis._length)return 'right';
 return 'plot';
}

export function rateDataRange(values) {
 let low=Infinity,high=-Infinity;
 for(const value of values)if(Number.isFinite(value)){low=Math.min(low,value);high=Math.max(high,value);}
 if(!Number.isFinite(low))return [-1,1];
 const padding=low===high?Math.max(Math.abs(low)*.05,1e-3,low===0?1:0):(high-low)*.08;
 return [low-padding,high+padding];
}

function fitDriftHoverDiagnostic(point,span) {
 const fit=point.fit;
 if(!fit)return '';
 const sigmaText=sigma=>Number.isFinite(sigma)?sigma.toPrecision(3)+' ns':'unavailable';
 const lines=['Fit center σ: '+sigmaText(fit.centerSigmaNs),
  'Reference center σ: '+sigmaText(fit.referenceCenterSigmaNs)];
 if(fit.driftUncertaintyReason)lines.push(fit.driftUncertaintyReason);
 if(fit.centerSigmaNs===null&&fit.warning)lines.push(fit.warning);
 if(fit.retryReason)lines.push('Retry: '+fit.retryReason);
 if(fit.seedEligible===false)lines.push('Not used to initialize the next fit.'+(fit.seedReason?' '+fit.seedReason:''));
 if(Number.isFinite(fit.driftSigmaNs)&&fit.driftSigmaNs>0&&fit.driftSigmaNs>=span)
  lines.push('Error bar suppressed: uncertainty ≥ vertical span.');
 return '<br>'+lines.join('<br>');
}
export function rateTraces(points,left='rate',right='centroid',manualRange=null) {
 const l=leftMetrics[left],r=rightMetrics[right], x=points.map(p=>p.elapsed);
 const y=points.map(p=>finiteOrNull(r.get(p)));
 const range=manualRange??rateDataRange(y);
 const span=Math.abs(range[1]-range[0]);
 const traces=[{
  name:l.name,type:'scatter',mode:'lines+markers',connectgaps:false,x,
  y:points.map(p=>finiteOrNull(l.get(p))),
  line:{color:'#18856c',width:1.5},marker:{size:5},
  customdata:points.map(p=>rateHoverValue(l.get(p),l.error?.(p))),
  hovertemplate:'%{x:.2f} min<br>%{customdata} '+l.unit+'<extra></extra>',
 },{
  name:r.name,type:'scatter',mode:'markers',connectgaps:false,yaxis:'y2',x,y,
  marker:{size:5,color:'#c36a22'},
  customdata:points.map(p=>rateHoverValue(r.get(p),r.error(p))),
  ...(right==='fit'?{text:points.map(p=>fitDriftHoverDiagnostic(p,span))}:{}),
  hovertemplate:'%{x:.2f} min<br>'+r.name+': %{customdata}'+(r.unit?' '+r.unit:'')+(right==='fit'?'%{text}':'')+'<extra></extra>',
 }];
 // Overlay matching markers with error bars only on eligible points.
 // Using visible, coincident markers keeps Plotly's error-bar trace
 // independent of any connecting lines or zero-sized marker rendering.
 const errors={x:[],y:[],array:[]};
 points.forEach((p,i)=>{
  const sigma=r.error(p);
  if(y[i]!==null&&Number.isFinite(sigma)&&sigma>0&&sigma<span){
   errors.x.push(x[i]);errors.y.push(y[i]);errors.array.push(sigma);
  }
 });
 if(errors.x.length)traces.push({name:r.name+' uncertainty',type:'scatter',mode:'markers',yaxis:'y2',
  x:errors.x,y:errors.y,marker:{size:5,color:'#c36a22'},hoverinfo:'skip',showlegend:false,
  error_y:{type:'data',array:errors.array,visible:true,color:'#c36a22',thickness:1,width:3}});
 return {traces,range,leftTitle:l.title,rightTitle:r.title};
}

// Only the Node server talks to the MCS. Browser polls its cached state.
export const MCS_VIEW_REFRESH_MS = 2000;

export function rateHistoryCsv(points) {
 const columns = new Set(['elapsedMinutes','sampleTimeUtc','rateEventsPerSecond','driftNs','temperatureC','temperatureSigmaC']);
 const rows = points.map(({elapsed,rate,...metrics}) => {
  const row = new Map([['elapsedMinutes',elapsed],['rateEventsPerSecond',rate]]);
  function addFields(fields,prefix = '') {
   for (const [key,value] of Object.entries(fields)) {
    const column=prefix+key;
    if (value && typeof value==='object') addFields(value,column+'.');
    else {columns.add(column);row.set(column,value);}
   }
  }
  addFields(metrics);
  return row;
 });
 function cell(value) {
  if (value==null) return '';
  if (typeof value!=='string') return String(value);
  const safe=/^[\s]*[=+\-@]/.test(value) || /^[\t\r\n]/.test(value) ? "'"+value : value;
  return '"'+safe.replaceAll('"','""')+'"';
 }
 return [[...columns].join(','),...rows.map(row=>Array.from(columns,column=>cell(row.get(column))).join(','))].join('\r\n')+'\r\n';
}

function detachPlot(plot,path,name,title) {
 let popup;
 return ()=>{
  const view=plot.ownerDocument.defaultView;
  if(!popup||popup.closed)popup=view.open(path,name,'popup,width=900,height=540');
  if(popup)popup.focus();
  else view.alert('Allow pop-ups for this site to detach the '+title+'.');
 };
}

export function initializeMcsPlot({plot, status, selector, readButton, acquisitionStatus, acquisitionTime, ratePlot, rateStatus, latestRateRead, rateMenu, clearHistoryButton, fitControls, detachedSpectrum=false, plotly, fetcher = fetch, schedule = setInterval}) {
 let reading = false, pending = false, controlsPending = 0, controlQueue = Promise.resolve();
 let token, appliedVersion, plottedKey, rateKey, drawingSpectrum = false, relayoutBound = false;
 let visibleRange = null, currentState, spectrumQueue=Promise.resolve();
 let viewportSource, lastServerRange=null, lastRenderedRange=null, renderedSource, renderingRange, serverViewportPending=false,deferredSpectrum=false;
 const sameRange=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
 const spectrumSource=state=>JSON.stringify([state.target,state.channel,state.spectrum?.firstBinTimeNs,
  state.spectrum?.binWidthNs,state.spectrum?.numberOfBins]);
 let fitUI;
 let leftMetric='rate',rightMetric='centroid',manualRightRange=null,rateAxisRevision,drawingRate=false,rateRelayoutBound=false;
 let rateQueue=Promise.resolve();
 const timestamp = value => new Date(value).toLocaleTimeString();
 let printing = false;
 function printButton(title) {
  return {
   name:'Print '+title,
   icon:{width:24,height:24,path:'M6 2h12v5H6zM4 8h16a2 2 0 0 1 2 2v7h-4v5H6v-5H2v-7a2 2 0 0 1 2-2zm4 7v5h8v-5zm10-4v2h2v-2z'},
   async click(graph) {
    if(printing)return;
    printing=true;
    const doc=graph.ownerDocument;
    const view=doc.defaultView;
    const page=doc.createElement('section');
    page.className='mcs-print-plot';
    const cleanup=()=>{
     view.removeEventListener('afterprint',cleanup);
     page.remove();
     printing=false;
    };
    try {
     const caption=doc.createElement('h1');
     caption.textContent=title;
     const image=doc.createElement('img');
     image.alt=title;
     image.src=await plotly.toImage(graph,{format:'svg',width:graph.clientWidth,height:graph.clientHeight});
     await image.decode();
     page.append(caption,image);
     doc.body.append(page);
     view.addEventListener('afterprint',cleanup,{once:true});
     view.print();
    } catch(error) {
     cleanup();
     view.alert('Could not print '+title+'. '+error.message);
    }
   },
  };
 }
 const spectrumPrint=printButton('Time-of-flight spectrum');
 const ratePrint=printButton('Rate meter');
 let savingPng=false;
 function serverPngButton(plotType) {
  return {
   name:'Save PNG to data server',
   icon:{width:24,height:24,path:'M3 3h15l3 3v15H3zm4 0v7h10V3zm0 11v5h10v-5z'},
   async click(graph) {
    if(savingPng)return;
    savingPng=true;
    const view=graph.ownerDocument.defaultView;
    try {
     const session=await sessionToken();
     const png=await plotly.toImage(graph,{format:'png',width:graph.clientWidth,height:graph.clientHeight});
     const response=await fetcher('/api/mcs/plot-png',{
      method:'POST',headers:{'Content-Type':'application/json','X-MRTOF-Token':session},
      body:JSON.stringify({plot:plotType,png}),
     });
     const result=await response.json();
     if(!response.ok)throw Error(result.error||'Server could not save the plot.');
     view.alert('PNG saved on the Node server.\n'+result.path);
    } catch(error) {
     view.alert('Could not save PNG to the data server. '+error.message);
    } finally {
     savingPng=false;
    }
   },
  };
 }
 const spectrumControls=[spectrumPrint,serverPngButton('spectrum')];
 const rateControls=[ratePrint,serverPngButton('rate')];
 async function sessionToken() {
  const response = await fetcher('/api/session', {cache:'no-store'});
  if (!response.ok) throw Error('Could not open server session');
  const session = await response.json();
  if (token !== session.token) { appliedVersion = undefined; plottedKey = undefined; rateKey = undefined; manualRightRange=null;rateAxisRevision=undefined;viewportSource=undefined;renderedSource=undefined;deferredSpectrum=false; }
  token = session.token;
  return token;
 }
 function rememberRange(next) {
  if(sameRange(next,visibleRange))return;
  visibleRange=next;serverViewportPending=false;
  if(!detachedSpectrum)void control({channel:Number(selector.value),range:next});
 }
 const rangeChanged = event => {
  let next;
  if (event['xaxis.autorange'] === true) next = null;
  else {
   if (!('xaxis.range' in event || 'xaxis.range[0]' in event || 'xaxis.range[1]' in event)) return;
   const r = event['xaxis.range'] ?? [
    event['xaxis.range[0]'] ?? visibleRange?.[0] ?? plot.layout?.xaxis?.range?.[0],
    event['xaxis.range[1]'] ?? visibleRange?.[1] ?? plot.layout?.xaxis?.range?.[1],
   ];
   if (!Array.isArray(r) || r.length !== 2 || !r.every(Number.isFinite) || r[0] === r[1]) return;
   next = [...r].sort((a,b)=>a-b);
  }
  // Ignore only a redraw's own range echo, not a new user zoom that
  // happens to arrive while Plotly.react is still resolving.
  if(drawingSpectrum&&sameRange(next,renderingRange))return;
  rememberRange(next);
  if(deferredSpectrum&&currentState)void drawSpectrum(currentState).catch(reportError);
 };
 function syncViewport(state) {
  const source=spectrumSource(state),range=detachedSpectrum?null:state.range??null;
  if(source!==viewportSource||!sameRange(range,lastServerRange)){
   serverViewportPending=source!==viewportSource||!sameRange(range,visibleRange);
   viewportSource=source;visibleRange=range;
  }
  lastServerRange=range;
 }
 function capturePlotRange(source) {
  // Trackpad gestures can update the actual axis before the final debounced
  // relayout event. Capture that viewport rather than repainting stale data.
  if(drawingSpectrum||serverViewportPending||renderedSource!==source)return;
  const axis=plot._fullLayout?.xaxis;
  if(!axis)return;
  let actual;
  if(axis.autorange===true)actual=null;
  else if(axis.autorange===false&&Array.isArray(axis.range)&&axis.range.length===2&&axis.range.every(Number.isFinite)&&axis.range[0]!==axis.range[1])
   actual=[...axis.range].sort((a,b)=>a-b);
  else return;
  if(sameRange(actual,visibleRange)||sameRange(actual,lastRenderedRange))return;
  rememberRange(actual);
 }
 function drawSpectrum(state) {
  spectrumQueue=spectrumQueue.catch(()=>{}).then(()=>renderSpectrum(currentState??state));
  return spectrumQueue;
 }
 async function renderSpectrum(state) {
  const {spectrum} = state;
  const source=spectrumSource(state);
  // Plotly marks a native wheel/pan gesture as replotting until its final
  // debounced relayout. Repainting during that window can cancel the gesture.
  if(plot._fullLayout?._replotting&&renderedSource===source&&!serverViewportPending){
   deferredSpectrum=true;return;
  }
  deferredSpectrum=false;
  capturePlotRange(source);
  const range=visibleRange;
  const key = JSON.stringify([source,range,spectrum?.readAt,fitUI?.revision]);
  if (key === plottedKey&&!serverViewportPending) return;
  // Keep the vertical-axis UI state across data reads and horizontal zooms.
  // Only a different source/geometry invalidates the entire plot revision.
  const revision = source;
  drawingSpectrum = true;renderingRange=range;
  try {
   await plotly.react(plot,spectrum?[spectrumTrace(spectrum),...(fitUI?.result?[fitTrace(fitUI.result)]:[])]:[],{
    autosize:true,uirevision:revision,dragmode:'zoom',showlegend:false,
    margin:{l:66,r:15,t:36,b:45},plot_bgcolor:'#fff',paper_bgcolor:'#fff',
    xaxis:{title:{text:'Time of flight (µs)'},exponentformat:'none',uirevision:JSON.stringify([source,range]),...(range?{range,autorange:false}:{autorange:true})},
    yaxis:{title:{text:Number.isFinite(spectrum?.binWidthNs)?'Counts / '+spectrum.binWidthNs+' ns':'Counts'},rangemode:'tozero'},
    shapes:fitUI?.roi?[roiShape(fitUI.roi)]:[],
   },{responsive:true,displaylogo:false,displayModeBar:true,scrollZoom:true,modeBarButtonsToAdd:spectrumControls});
   plottedKey = key;renderedSource=source;lastRenderedRange=range;
   if(source===viewportSource&&sameRange(range,visibleRange))serverViewportPending=false;
   fitUI?.layoutPanel();
  } finally { drawingSpectrum = false;renderingRange=undefined; }
  if (!relayoutBound && typeof plot.on === 'function') {
   plot.on('plotly_relayout',rangeChanged);
   if(fitUI)plot.on('plotly_afterplot',fitUI.layoutPanel);
   relayoutBound = true;
  }
 }
 function drawRate(rate) {
  rateQueue=rateQueue.catch(()=>{}).then(()=>renderRate(rate));
  return rateQueue;
 }
 function rateRangeChanged(event) {
  if(drawingRate)return;
  let next;
  if(event['yaxis2.autorange']===true)next=null;
  else if('yaxis2.range' in event||'yaxis2.range[0]' in event||'yaxis2.range[1]' in event){
   next=event['yaxis2.range']??[
    event['yaxis2.range[0]']??ratePlot.layout?.yaxis2?.range?.[0],
    event['yaxis2.range[1]']??ratePlot.layout?.yaxis2?.range?.[1]];
   if(!Array.isArray(next)||next.length!==2||!next.every(Number.isFinite)||next[0]===next[1])return;
  } else return;
  if(JSON.stringify(next)===JSON.stringify(manualRightRange))return;
  manualRightRange=next;
  rateKey=undefined;
  if(currentState?.rate)void drawRate(currentState.rate).catch(reportError);
 }
 async function renderRate(rate) {
  if (!rate) return;
  if (rateStatus) {
   const latest=rate.points.at(-1);
   const temperature=Number.isFinite(latest?.temperatureC)
    ? latest.temperatureC.toFixed(2)+' °C' : 'temperature unavailable';
   rateStatus.textContent=rate.message+(leftMetric==='temperature'&&latest?' · '+temperature:'');
   rateStatus.title=[latest?.fitError,latest?.fit?.warning,latest?.fit?.driftUncertaintyReason].filter(Boolean).join(' · ');
  }
  if (!ratePlot) return;
  const axisRevision=JSON.stringify([rate.revision,rate.driftRevision,rightMetric]);
  if(axisRevision!==rateAxisRevision){manualRightRange=null;rateAxisRevision=axisRevision;}
  const points=rate.points;
  const key=JSON.stringify([rate.revision,rate.driftRevision,leftMetric,rightMetric,manualRightRange,points]);
  if (key===rateKey) return;
  const {traces,range,leftTitle,rightTitle}=rateTraces(points,leftMetric,rightMetric,manualRightRange);
  drawingRate=true;
  try {
   await plotly.react(ratePlot,traces,{
    autosize:true,uirevision:'rate-'+rate.revision,showlegend:false,
    margin:{l:66,r:66,t:36,b:45},
    plot_bgcolor:'#fff',paper_bgcolor:'#fff',
    xaxis:{title:{text:'Elapsed time (min)'},rangemode:'tozero'},
    yaxis:{title:{text:leftTitle,font:{color:'#18856c'}},tickfont:{color:'#18856c'},rangemode:leftMetric==='rate'?'tozero':'normal',visible:true,
     uirevision:'left-'+rate.revision+'-'+leftMetric},
    yaxis2:{title:{text:rightTitle,font:{color:'#c36a22'}},tickfont:{color:'#c36a22'},visible:true,
     overlaying:'y',side:'right',showgrid:false,zeroline:false,autorange:false,range,
     uirevision:'right-'+axisRevision},
   },{responsive:true,displaylogo:false,displayModeBar:true,modeBarButtonsToAdd:rateControls});
   rateKey=key;
  } finally {drawingRate=false;}
  if(!rateRelayoutBound&&typeof ratePlot.on==='function'){
   ratePlot.on('plotly_relayout',rateRangeChanged);rateRelayoutBound=true;
  }
 }
 function showAcquisition(acquisition) {
  if (!acquisitionStatus || !acquisitionTime) return;
  if (!acquisition) {
   acquisitionStatus.dataset.state = 'unknown';
   acquisitionTime.textContent = 'Acquisition status unavailable';
   return;
  }
  const {running, runtimeMs} = acquisition;
  const seconds = runtimeMs / 1000;
  const duration = seconds > 3600 ? (seconds / 3600).toFixed(2) + ' h' : Math.floor(seconds) + ' s';
  acquisitionStatus.dataset.state = running ? 'running' : 'stopped';
  acquisitionTime.textContent = (running ? 'Running for ' : 'Ran for ') + duration;
 }
 async function apply(state) {
  showAcquisition(state.acquisition);
  if (appliedVersion === state.version) {
   if(deferredSpectrum)await drawSpectrum(state);
   return;
  }
  currentState=state;
  if(latestRateRead){
   const latest=state.rate?.points.at(-1);
   const rate=Number.isFinite(latest?.rate)?latest.rate.toFixed(2)+' events/s':'—';
   const fit=latest?.fit;
   const sigmaUs=Number.isFinite(fit?.centerSigmaNs)?fit.centerSigmaNs/1000:null;
   const center=Number.isFinite(fit?.centerUs)?rateHoverValue(fit.centerUs,sigmaUs,6)+' µs':'—';
   latestRateRead.textContent=latest
    ?'Rate '+rate+' · Fit center '+center
    :'Waiting for a rate read…';
  }
  if (plot) {
   if(selector)selector.value=String(state.channel);
   syncViewport(state);
   fitUI?.update(state);
   await drawSpectrum(state);
  }
  await drawRate(state.rate);
  appliedVersion=state.version;
  if (state.error && rateStatus) rateStatus.textContent='Spectrum read failed · rate history not updated.';
  if (!plot) return;
  const spectrum=state.spectrum;
  if (state.mode==='simulation') {status.textContent='Simulation mode · No hardware read';status.title='';return;}
  if (state.mode==='unconfigured') {status.textContent=state.error??'Set the MCS IP in Preferences to display the spectrum.';status.title='';return;}
  if (state.error) {
   status.textContent='MCS unavailable: '+state.error+(spectrum?' · Last successful read '+timestamp(spectrum.readAt)+' (stale)':'');
   status.title='';return;
  }
  if (!spectrum) {status.textContent=state.reading?'Reading spectrum…':'Waiting for spectrum…';status.title='';return;}
  const failed=spectrum.failedSegments??[];
  const warning=failed.length?'Partial spectrum · ':'';
  const delay=spectrum.acquisitionDelayNs;
  const delayText=Number.isFinite(delay)?(delay/1e6).toFixed(6)+' ms':'unavailable';
  status.textContent=`${warning}Updated ${timestamp(spectrum.readAt)} · TAG${state.channel} · Acquisition delay: ${delayText} · ${spectrum.binWidthNs.toPrecision(4)} ns/bin · Refresh every 30 s`;
  status.title=[
   ...(Number.isFinite(spectrum.runtimeMs)?[`MCS acquisition runtime: ${(spectrum.runtimeMs/1000).toFixed(3)} s`]:[]),
   ...(spectrum.runtimeError?['MCS runtime check unavailable: '+spectrum.runtimeError]:[]),
   ...(Number.isFinite(spectrum.fstchan)?[`Raw MCS fstchan: ${spectrum.fstchan}; acquisition delay = 4 × fstchan × bin width`]:[]),
   ...failed.map(segment=>`Bins ${segment.firstBin}–${segment.lastBinExclusive-1}: ${segment.error}`),
  ].join('\n');
 }
 async function getState() {
  const session=await sessionToken();
  const response=await fetcher('/api/mcs/spectrum',{cache:'no-store',headers:{'X-MRTOF-Token':session}});
  const state=await response.json();
  if(!response.ok)throw Error(state.error||'MCS state unavailable');
  return state;
 }
 function reportError(error) {
  if(status)status.textContent='MCS unavailable: '+error.message;
  if(rateStatus) rateStatus.textContent='Could not retrieve rate history.';
 }
 async function refresh() {
  if (reading || controlsPending) {pending=true;return;}
  reading=true;
  try {
   const state=await getState();
   if (!controlsPending) await apply(state);
  } catch(error) {
   if(!controlsPending){
    showAcquisition(null);
    reportError(error);
   }
  }
  finally {
   reading=false;
   if(pending&&!controlsPending){pending=false;void refresh();}
  }
 }
 function control(values) {
  controlsPending++;
  // Serialize successive UI gestures; only apply the latest response.
  controlQueue=controlQueue.catch(()=>{}).then(async()=>{
   try {
    const session=await sessionToken();
    const response=await fetcher('/api/mcs/spectrum',{method:'POST',headers:{'Content-Type':'application/json','X-MRTOF-Token':session},body:JSON.stringify(values)});
    const state=await response.json();
    if(!response.ok)throw Error(state.error||'MCS selection failed');
    if(controlsPending===1)await apply(state);
   } catch(error){appliedVersion=undefined;reportError(error);}
   finally {
    controlsPending--;
    if(!controlsPending){pending=false;void refresh();}
   }
  });
  return controlQueue;
 }
 if(fitControls)fitUI=createMcsFitUI({plot,...fitControls,
  localRoi:detachedSpectrum,
  onRoiChange:detachedSpectrum?undefined:roi=>void control({channel:Number(selector.value),roi}),
  onDetach:detachPlot(plot,'/spectrum.html','mrtof-spectrum','Time-of-flight spectrum'),
  redraw:()=>currentState?drawSpectrum(currentState).catch(reportError):Promise.resolve(),
  requestFit:async input=>{
   const session=await sessionToken();
   const response=await fetcher('/api/mcs/fit',{method:'POST',headers:{'Content-Type':'application/json','X-MRTOF-Token':session},body:JSON.stringify(input)});
   const result=await response.json();
   if(!response.ok)throw Error(result.error||'Peak fit failed.');
   return result;
  },
 });
 // Both the existing Shift-click and ordinary context-click select a menu
 // according to the Plotly data/left-axis/right-axis hit region.
 if (ratePlot && rateMenu && clearHistoryButton) {
  const downloadButton=rateMenu.querySelector?.('#mcsDownloadRateHistory');
  const detachButton=rateMenu.querySelector?.('#mcsDetachRatePlot');
  const metrics=Array.from(rateMenu.querySelectorAll?.('[data-rate-metric]')??[]);
  const buttons=[detachButton,downloadButton,clearHistoryButton,...metrics].filter(Boolean);
  const closeMenu = () => {rateMenu.hidden=true;};
  const openMenu = (region,x,y) => {
   if(!region){closeMenu();return;}
   const bounds=rateMenu.parentElement.getBoundingClientRect();
   for(const button of buttons){
    const area=button.dataset?.rateRegion??'plot';
    button.hidden=area!==region;
    if(button.dataset?.rateMetric)button.setAttribute('aria-checked',
     String(button.dataset.rateMetric===(area==='left'?leftMetric:rightMetric)));
   }
   rateMenu.hidden=false;
   rateMenu.style.left=Math.max(0,Math.min(x-bounds.left,bounds.width-rateMenu.offsetWidth))+'px';
   rateMenu.style.top=Math.max(0,Math.min(y-bounds.top,bounds.height-rateMenu.offsetHeight))+'px';
   buttons.find(button=>!button.hidden)?.focus();
  };
  const suppressShift = event => {
   if (event.shiftKey&&event.button===0&&rateContextRegion(ratePlot,event)) {event.preventDefault();event.stopPropagation();}
  };
  ratePlot.addEventListener('pointerdown',suppressShift,true);
  ratePlot.addEventListener('mousedown',suppressShift,true);
  ratePlot.addEventListener('click',event=>{
   if (!event.shiftKey||event.button!==0) return;
   const region=rateContextRegion(ratePlot,event);
   if(!region)return;
   event.preventDefault();event.stopPropagation();
   openMenu(region,event.clientX,event.clientY);
  },true);
  ratePlot.addEventListener('contextmenu',event=>{
   const region=rateContextRegion(ratePlot,event);
   if(!region)return;
   event.preventDefault();event.stopPropagation();
   openMenu(region,event.clientX,event.clientY);
  },true);
  ratePlot.addEventListener('keydown',event=>{
   if (event.key==='ContextMenu'||(event.shiftKey&&event.key==='F10')) {
    event.preventDefault();
    const bounds=ratePlot.getBoundingClientRect();
    openMenu('plot',bounds.left+12,bounds.top+12);
   }
  });
  clearHistoryButton.addEventListener('click',()=>{
   closeMenu();
   void control({clearHistory:true});
  });
  const detachRate=detachPlot(ratePlot,'/rate-meter.html','mrtof-rate-meter','Rate meter');
  detachButton?.addEventListener('click',()=>{
   closeMenu();
   detachRate();
  });
  downloadButton?.addEventListener('click',async ()=>{
   closeMenu();
   downloadButton.disabled=true;
   try {
    const state=await getState();
    const csv=rateHistoryCsv(state.rate.points);
    const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));
    const link=ratePlot.ownerDocument.createElement('a');
    link.href=url;
    link.download='mcs-rate-history.csv';
    link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
   } catch (error) {
    (status??rateStatus).textContent='Could not download rate history. '+error.message;
   } finally {
    downloadButton.disabled=false;
   }
  });
  for(const button of metrics)button.addEventListener('click',()=>{
   const {rateRegion,rateMetric}=button.dataset;
   if(rateRegion==='left'&&Object.hasOwn(leftMetrics,rateMetric))leftMetric=rateMetric;
   else if(rateRegion==='right'&&Object.hasOwn(rightMetrics,rateMetric))rightMetric=rateMetric;
   closeMenu();
   if(currentState?.rate)void drawRate(currentState.rate).catch(reportError);
  });
  const doc=ratePlot.ownerDocument;
  doc?.addEventListener('pointerdown',event=>{if(!rateMenu.contains(event.target))closeMenu();});
  doc?.addEventListener('keydown',event=>{if(!rateMenu.hidden&&event.key==='Escape'){closeMenu();ratePlot.focus();}});
 }
 void refresh();
 const interval=schedule(refresh,MCS_VIEW_REFRESH_MS);
 selector?.addEventListener('change',()=>{status.textContent='Reading selected spectrum…';void control({channel:Number(selector.value)});});
 readButton?.addEventListener('click',()=>{status.textContent='Reading spectrum…';void control({readNow:true});});
 return {refresh,interval};
}

if (typeof document !== 'undefined') {
 initializeMcsPlot({
  plot: document.getElementById('mcsSpectrumPlot'),
  status: document.getElementById('mcsSpectrumStatus'),
  selector: document.getElementById('mcsSpectrumChannel'),
  readButton: document.getElementById('mcsReadNow'),
  acquisitionStatus: document.getElementById('mcsAcquisitionStatus'),
  acquisitionTime: document.getElementById('mcsAcquisitionTime'),
  ratePlot: document.getElementById('mcsRatePlot'),
  rateStatus: document.getElementById('mcsRateStatus'),
  latestRateRead: document.getElementById('mcsLatestRateRead'),
  rateMenu: document.getElementById('mcsRateMenu'),
  clearHistoryButton: document.getElementById('mcsClearHistory'),
  detachedSpectrum: document.body.classList.contains('mcs-detached-spectrum'),
  fitControls:document.getElementById('mcsFitPanel')?{
   menu:document.getElementById('mcsFitMenu'),clearButton:document.getElementById('mcsClearRoi'),clearFitButton:document.getElementById('mcsClearFit'),
   detachButton:document.getElementById('mcsDetachSpectrum'),
   fitButton:document.getElementById('mcsFitRoi'),panel:document.getElementById('mcsFitPanel'),
   closePanelButton:document.getElementById('mcsCloseFitPanel'),handle:document.getElementById('mcsFitHandle'),refitButton:document.getElementById('mcsRefit'),
   panelStatus:document.getElementById('mcsFitPanelStatus'),metricList:document.getElementById('mcsFitMetrics'),
   metricFields:{center:document.getElementById('mcsFitCenter'),fwhm:document.getElementById('mcsFitFwhm'),
    mrp:document.getElementById('mcsFitMrp'),skewness:document.getElementById('mcsFitSkewness')},
  }:null,
  plotly: window.Plotly,
 });
}
