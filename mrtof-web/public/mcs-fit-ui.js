import {elementScale,layoutRect} from './layout-coordinates.js';

// Local ROI independent of the shared server-side zoom/rate selection.
export function roiShape(roi) {
 return {type:'rect',xref:'x',yref:'paper',x0:roi[0],x1:roi[1],y0:0,y1:1,
  fillcolor:'rgba(255,200,0,0.20)',line:{color:'rgba(180,120,0,0.8)',width:1},layer:'below'};
}

export function fitTrace(result) {
 return {name:result.modelName,type:'scatter',mode:'lines',x:result.fitCurve.map(p=>p.x),
  y:result.fitCurve.map(p=>p.y),line:{color:'#161616',width:2},
  hovertemplate:'Fit: %{x:.6f} µs<br>%{y:.3f} counts<extra></extra>'};
}

const geometryKey=state=>JSON.stringify([state.target,state.spectrum?.firstBinTimeNs,
 state.spectrum?.binWidthNs,state.spectrum?.numberOfBins]);
const sourceKey=state=>JSON.stringify([geometryKey(state),state.channel]);
const readKey=state=>JSON.stringify([sourceKey(state),state.spectrum?.readAt]);

// Convert only events in the actual plot area (not axes/toolbar) to data.
export function plotPosition(plot,event) {
 const {xaxis,yaxis}=plot._fullLayout??{};
 if(!xaxis||!yaxis||typeof xaxis.p2d!=='function')return null;
 const rect=layoutRect(plot);
 const x=(event.clientX/elementScale(plot))-rect.left-xaxis._offset,y=(event.clientY/elementScale(plot))-rect.top-yaxis._offset;
 if(x<0||x>xaxis._length||y<0||y>yaxis._length)return null;
 return {x,axis:xaxis,yaxis,left:rect.left+xaxis._offset};
}

// Size in actual plot-axis pixels, not the outer Plotly container.
// The border and padding are included in the area limit.
const clamp01=value=>Math.max(0,Math.min(1,value));
export function fitPanelGeometry(w,h,roiPixel,position=null,contentWidth=Infinity) {
 if(!Number.isFinite(w)||!Number.isFinite(h)||w<=6||h<=6)return null;
 const maxArea=w*h/4, ratio=2.6;
 const width=Math.min(216,w-6,Math.sqrt(maxArea*ratio),(h-6)*ratio);
 const height=Math.min(84,h-6,maxArea/width,width/ratio);
 // Put the panel on the side opposite the selected peak.
 const right=Number.isFinite(roiPixel)&&roiPixel<w/2;
 const fittedWidth=Math.min(width,contentWidth);
 const travelX=Math.max(0,w-fittedWidth-6),travelY=Math.max(0,h-height-6);
 return {width:fittedWidth,height,x:3+travelX*(position?clamp01(position.x):right?1:0),
  y:3+travelY*(position?clamp01(position.y):0),fontSize:Math.min(12,width/19,height/6.6)};
}

// Use two significant digits in the uncertainty and round the central
// value to the same place. For sub-unit errors, parentheses contain
// the corresponding last-place digits (100.00(51)); larger errors
// are written in the original units (100.0(5.1)).
export function formatMeasurement(value,sigma,fallbackDigits=3,missingError='') {
 if(!Number.isFinite(value))return '';
 if(!Number.isFinite(sigma)||sigma<0)return value.toFixed(fallbackDigits)+missingError;
 if(sigma===0)return value.toFixed(fallbackDigits)+'(0)';
 const uncertainty=Number(sigma.toPrecision(2));
 const places=1-Math.floor(Math.log10(uncertainty));
 if(!Number.isFinite(places)||places>100)return value.toPrecision(6)+'('+sigma.toPrecision(2)+')';
 const decimals=Math.max(0,places);
 const step=10**Math.max(0,-places);
 const roundedValue=places<0?Math.round(value/step)*step:value;
 const error=uncertainty<1?String(Math.round(uncertainty*10**places)):uncertainty.toFixed(decimals);
 return roundedValue.toFixed(decimals)+'('+error+')';
}

export function fitMetricText(result) {
 const center=result.params.center, width=result.params.fwhm;
 const centerText=formatMeasurement(center.value,center.sigma,6,'(?)');
 return {center:centerText,fwhm:(width.value*1000).toPrecision(5),
  mrp:Number.isFinite(result.metrics?.mrp)?result.metrics.mrp.toLocaleString('en-US',{maximumSignificantDigits:5}):'—',
  skewness:Number.isFinite(result.metrics?.skewness)?(100*result.metrics.skewness).toFixed(2)+'%':'—'};
}

export function createMcsFitUI({plot,menu,expandButton,clearButton,clearFitButton,fitButton,panel,closePanelButton,handle,refitButton,
 panelStatus,metricList,metricFields,redraw,requestFit,onRoiChange=()=>{},localRoi=false,detachButton,onDetach,
 prepareMenu,modeButton,getMode,onToggleMode,scaleButton,getScale,onToggleScale}) {
 let state,roi=null,result=null,fitReadKey=null,drag=null,revision=0,serial=0,pending=false,fitError='';
 let panelPosition=null,panelDrag=null,panelDismissed=false;
 const doc=plot.ownerDocument;
 const stop=event=>{event.preventDefault();event.stopImmediatePropagation();};
 const closeMenu=()=>{menu.hidden=true;};
 function layoutPanel() {
  if(panel.hidden)return null;
  const {xaxis,yaxis}=plot._fullLayout??{};
  const roiMid=roi?roi[0]+(roi[1]-roi[0])/2:NaN;
  const panelBounds=[xaxis?._length,yaxis?._length,xaxis?.d2p?.(roiMid),panelPosition];
  let geometry=fitPanelGeometry(...panelBounds);
  if(!geometry){panel.style.visibility='hidden';return null;}
  let fontSize=geometry.fontSize;
  if(!metricList.hidden){
   panel.style.fontSize=fontSize+'px';
   panel.style.width='max-content';
   const contentWidth=layoutRect(panel).width;
   if(contentWidth>geometry.width&&geometry.width>2){
    // Scale the content inside the two one-pixel borders when space is tight.
    fontSize*=(geometry.width-2)/(contentWidth-2);
    panel.style.fontSize=fontSize+'px';
   }
   geometry=fitPanelGeometry(...panelBounds,layoutRect(panel).width);
  }
  const rect=layoutRect(plot), parent=layoutRect(panel.parentElement);
  Object.assign(panel.style,{visibility:'visible',
   left:rect.left-parent.left+xaxis._offset+geometry.x+'px',
   top:rect.top-parent.top+yaxis._offset+geometry.y+'px',
   width:geometry.width+'px',height:geometry.height+'px',fontSize:fontSize+'px'});
  return {...geometry,w:xaxis._length,h:yaxis._length,axisLeft:rect.left+xaxis._offset,axisTop:rect.top+yaxis._offset};
 }
 // A normalized position preserves the chosen location through redraws and
 // resizing while keeping the panel inside the actual plotting rectangle.
 function movePanel(geometry,x,y) {
  const travelX=geometry.w-geometry.width-6,travelY=geometry.h-geometry.height-6;
  panelPosition={x:travelX>0?clamp01((x-3)/travelX):panelPosition?.x??0,
   y:travelY>0?clamp01((y-3)/travelY):panelPosition?.y??0};
  layoutPanel();
 }
 function finishPanelDrag(event) {
  if(!panelDrag||(event&&event.pointerId!==panelDrag.pointerId))return;
  const id=panelDrag.pointerId;
  panelDrag=null;
  if(handle.hasPointerCapture?.(id))handle.releasePointerCapture(id);
 }
 handle?.addEventListener('pointerdown',event=>{
  if(event.button!==0||panelDrag)return;
  const geometry=layoutPanel();
  if(!geometry)return;
  stop(event);handle.focus?.();
  panelDrag={pointerId:event.pointerId,
   dx:(event.clientX/elementScale(plot))-geometry.axisLeft-geometry.x,dy:(event.clientY/elementScale(plot))-geometry.axisTop-geometry.y};
  handle.setPointerCapture(event.pointerId);
 });
 handle?.addEventListener('pointermove',event=>{
  if(!panelDrag||event.pointerId!==panelDrag.pointerId)return;
  stop(event);
  const geometry=layoutPanel();
  if(geometry)movePanel(geometry,(event.clientX/elementScale(plot))-geometry.axisLeft-panelDrag.dx,
   (event.clientY/elementScale(plot))-geometry.axisTop-panelDrag.dy);
 });
 for(const name of ['pointerup','pointercancel','lostpointercapture'])
  handle?.addEventListener(name,finishPanelDrag);
 handle?.addEventListener('keydown',event=>{
  const directions={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
  const direction=directions[event.key],geometry=layoutPanel();
  if(!direction||!geometry)return;
  stop(event);
  const step=event.shiftKey?30:10;
  movePanel(geometry,geometry.x+step*direction[0],geometry.y+step*direction[1]);
 });
 function renderPanel() {
  panel.hidden=panelDismissed||(!result&&!pending&&!fitError);
  if(panel.hidden){finishPanelDrag();return;}
  const earlier=!!result&&fitReadKey!==readKey(state);
  panel.title=[earlier?'Fit from an earlier spectrum read. Refit to use the latest counts.':'',
   result?.warning??'',fitError].filter(Boolean).join(' ');
  refitButton.disabled=pending||!roi||!state?.spectrum||!!state.error;
  panelStatus.hidden=!!result;
  panelStatus.textContent=pending?'Fitting…':fitError;
  metricList.hidden=!result;
  if(result)for(const [key,value] of Object.entries(fitMetricText(result)))metricFields[key].textContent=value;
  layoutPanel();
 }
 const change=()=>{revision++;renderPanel();void redraw();};
 function resetFit() {serial++;result=null;fitReadKey=null;pending=false;fitError='';panelDismissed=false;clearFitButton.hidden=true;}
 function clearFit() {resetFit();closeMenu();change();}
 let expandHint=null;
 function cancelExpansion() {
  expandHint?.remove();
  expandHint=null;
  if(drag?.expandFrom)releaseDrag();
 }
 function setRoi(next,expandFrom) {
  if(JSON.stringify(next)===JSON.stringify(roi))return;
  roi=next;resetFit();onRoiChange(roi?[...roi]:null,expandFrom);change();
 }
 function clear() {closeMenu();setRoi(null);}
 function update(next) {
  const changedSource=state&&sourceKey(next)!==sourceKey(state);
  const newRun=state&&Number.isFinite(next.spectrum?.runtimeMs)&&
   Number.isFinite(state.spectrum?.runtimeMs)&&next.spectrum.runtimeMs<state.spectrum.runtimeMs;
  // Only the main plot follows the server's monitoring ROI.
  const hasServerRoi=!localRoi&&Object.hasOwn(next,'roi');
  const changedGeometry=state&&geometryKey(next)!==geometryKey(state);
  const nextRoi=hasServerRoi?(next.roi??null):changedGeometry?null:roi;
  const roiChanged=JSON.stringify(nextRoi)!==JSON.stringify(roi);
  if(changedSource||newRun||roiChanged||(!next.spectrum&&state?.spectrum)) {
   cancelExpansion();
   roi=nextRoi;resetFit();closeMenu();revision++;
  }
  state=next;
  // Keep the displayed fit over cumulative reads, but mark it as prior data.
  renderPanel();
 }
 function openMenu(x,y) {
  prepareMenu?.(x,y);
  cancelExpansion();
  if(expandButton)expandButton.disabled=!roi||!state?.spectrum;
  const bounds=layoutRect(menu.parentElement);
  if(modeButton)modeButton.textContent=getMode()==='markers'?'Line mode':'Point mode';
  if(scaleButton)scaleButton.textContent=getScale()==='log'?'Linear scale':'Log scale';
  clearButton.disabled=!roi;
  clearFitButton.hidden=!result;
  fitButton.disabled=pending||!roi||!state?.spectrum||!!state.error;
  menu.hidden=false;
  menu.style.left=Math.max(0,Math.min(x-bounds.left,bounds.width-menu.offsetWidth))+'px';
  menu.style.top=Math.max(0,Math.min(y-bounds.top,bounds.height-menu.offsetHeight))+'px';
  (fitButton.disabled?(clearButton.disabled?scaleButton??detachButton??plot:clearButton):fitButton).focus();
 }
 function releaseDrag() {
  const previous=drag;drag=null;
  previous.preview.remove();
  if(plot.hasPointerCapture(previous.pointerId))plot.releasePointerCapture(previous.pointerId);
  return previous;
 }
 function endDrag(event,commit) {
  if(!drag||event.pointerId!==drag.pointerId)return;
  stop(event);
  const previous=releaseDrag();
  const end=Math.max(0,Math.min(previous.axis._length,(event.clientX/elementScale(plot))-previous.left));
  if(previous.expandFrom)cancelExpansion();
  if(commit&&Math.abs(end-previous.start)>=3&&previous.source===sourceKey(state)) {
   const bounds=[previous.axis.p2d(previous.start),previous.axis.p2d(end)].sort((a,b)=>a-b);
   if(bounds.every(Number.isFinite)&&bounds[0]<bounds[1]) {
    const old=previous.expandFrom;
    setRoi(old?[Math.min(old[0],bounds[0]),Math.max(old[1],bounds[1])]:bounds,old);
   }
  }
 }
 plot.addEventListener('pointerdown',event=>{
  // The Analyzer uses Ctrl+left drag even on macOS.
  // Simulated scans use the shared ROI even without a hardware histogram.
  const simulatedMain=!localRoi&&state?.mode==='simulation';
  if(drag||(!event.ctrlKey&&!expandHint)||event.button!==0||(!state?.spectrum&&!simulatedMain))return;
  const p=plotPosition(plot,event);
  if(!p)return;
  stop(event);closeMenu();
  if(expandHint&&event.ctrlKey)return;
  const preview=doc.createElement('div');preview.className='mcs-roi-preview';
  Object.assign(preview.style,{left:(p.axis._offset+p.x)+'px',top:p.yaxis._offset+'px',height:p.yaxis._length+'px',width:'0px'});
  plot.appendChild(preview);
  drag={expandFrom:expandHint?roi:undefined,pointerId:event.pointerId,axis:p.axis,left:p.left,start:p.x,preview,source:sourceKey(state)};
  plot.setPointerCapture(event.pointerId);
 },true);
 plot.addEventListener('mousedown',event=>{if(drag||(expandHint&&event.ctrlKey))stop(event);},true);
 // Pointer capture does not capture wheel events. Plotly would zoom and
 // change the pixel-to-TOF mapping while the ROI is being drawn.
 plot.addEventListener('wheel',event=>{if(drag)stop(event);},{capture:true,passive:false});
 plot.addEventListener('pointermove',event=>{
  if(!drag||event.pointerId!==drag.pointerId)return;
  stop(event);
  const end=Math.max(0,Math.min(drag.axis._length,(event.clientX/elementScale(plot))-drag.left));
  drag.preview.style.left=drag.axis._offset+Math.min(drag.start,end)+'px';
  drag.preview.style.width=Math.abs(end-drag.start)+'px';
 },true);
 plot.addEventListener('pointerup',event=>endDrag(event,true),true);
 plot.addEventListener('pointercancel',event=>endDrag(event,false),true);
 plot.addEventListener('lostpointercapture',event=>endDrag(event,false),true);
 plot.addEventListener('contextmenu',event=>{
  if(!plotPosition(plot,event))return;
  stop(event);
  if(!event.ctrlKey&&!drag)openMenu((event.clientX/elementScale(plot)),(event.clientY/elementScale(plot)));
 });
 plot.addEventListener('keydown',event=>{
  if(event.key==='ContextMenu'||event.shiftKey&&event.key==='F10'){
   event.preventDefault();
   const bounds=layoutRect(plot);
   openMenu(bounds.left+12,bounds.top+12);
  }
 });
 doc.addEventListener('pointerdown',event=>{if(!menu.contains(event.target))closeMenu();});
 doc.addEventListener('keydown',event=>{if(!menu.hidden&&event.key==='Escape'){closeMenu();plot.focus();}});
 expandButton?.addEventListener('click',()=>{
  closeMenu();
  if(!roi||expandHint)return;
  expandHint=doc.createElement('div');
  expandHint.className='mcs-expand-hint';
  expandHint.textContent='Drag without Ctrl to expand ROI · Esc to cancel';
  plot.appendChild(expandHint);
  plot.focus();
 });
 doc.addEventListener('keydown',event=>{
  if(expandHint&&event.key==='Escape'){stop(event);cancelExpansion();}
 },true);
 clearButton.addEventListener('click',clear);
 clearFitButton.addEventListener('click',clearFit);
 detachButton?.addEventListener('click',()=>{closeMenu();onDetach();});
 for(const [button,toggle] of [[scaleButton,onToggleScale],[modeButton,onToggleMode]]){
  button?.addEventListener('click',()=>{
   closeMenu();
   plot.focus();
   toggle();
  });
 }
 closePanelButton.addEventListener('click',()=>{
  panelDismissed=true;
  renderPanel();
  plot.focus();
 });
 async function startFit() {
  closeMenu();
  if(pending||!roi||!state?.spectrum||state.error)return;
  resetFit();pending=true;change();
  const id=serial,key=readKey(state);
  const input={roi:[...roi],model:'dualExpGaussian',channel:state.channel,target:state.target,readAt:state.spectrum.readAt};
  try {
   const fit=await requestFit(input);
   if(id!==serial)return;
   result=fit;fitReadKey=key;clearFitButton.hidden=false;
  } catch(error) {
   if(id===serial)fitError=error.message;
  } finally {
   if(id===serial){pending=false;change();}
  }
 }
 fitButton.addEventListener('click',startFit);
 refitButton.addEventListener('click',startFit);
 return {update,layoutPanel,get roi(){return roi;},get result(){return result;},get earlierRead(){return !!result&&fitReadKey!==readKey(state);},get revision(){return revision;}};
}
