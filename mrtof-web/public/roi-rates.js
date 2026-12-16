import {parseIonLabel,formatComposition,lookupIon,parseNubase} from './acquisition.js';
import {plotPosition,roiShape} from './mcs-fit-ui.js';

const meterName='mrtof-roi-rate-meter';

export function setupRoiRates(plot,menu,getRange,control){
 const open=menu.querySelector('#openRates'),add=menu.querySelector('#addRate'),actions=menu.querySelector('#rateActions');
 let popup,state,rows=[],pending;
 const channel=typeof BroadcastChannel==='function'?new BroadcastChannel(meterName):null;
 if(channel)channel.onmessage=({data})=>{
  if(data==='open'){clearTimeout(pending);pending=null;}
 };
 function launch(){
  menu.hidden=true;
  if(popup&&!popup.closed){popup.focus();return;}
  if(pending)return;
  // A named window handles reloads. Other tab groups can only signal each other.
  channel?.postMessage('focus');
  pending=setTimeout(()=>{
   pending=null;
   popup=window.open('',meterName,'popup,width=840,height=480');
   if(!popup){window.alert('Allow pop-ups to open the ROI rate meter.');return;}
   if(popup.location.href==='about:blank')popup.location.replace('/roi-rates.html');
   popup.focus();
  },channel?150:0);
 }
 function change(rateRoi){
  menu.hidden=true;
  void control({rateRoi});
 }
 open.onclick=launch;
 add.onclick=()=>{
  const range=getRange();
  if(!range||!state?.spectrum)return;
  const name=window.prompt('ROI name','ROI '+(rows.length+1))?.trim();
  if(!name)return;
  change({action:'add',range,name,sourceId:state.rateRoiSource});
 };
 function prepare(x,y){
  add.disabled=!getRange()||!state?.spectrum||!!state.error;
  actions.replaceChildren();
  const p=plotPosition(plot,{clientX:x,clientY:y});
  if(!p)return;
  const tof=p.axis.p2d(p.x);
  for(const row of rows){
   if(tof<row.range[0]||tof>row.range[1])continue;
   function action(label,run){
    const button=document.createElement('button');
    button.type='button';
    button.setAttribute('role','menuitem');
    button.textContent=label;
    button.onclick=run;
    actions.append(button);
   }
   action(row.name+' · TAG'+row.tag+' → TAG'+(1-row.tag),()=>change({action:'tag',id:row.id,tag:1-row.tag}));
   action('Rename '+row.name+' · TAG'+row.tag,()=>{const name=window.prompt('ROI name',row.name)?.trim();if(name)change({action:'rename',id:row.id,name});});
   action('Remove '+row.name+' · TAG'+row.tag,()=>change({action:'remove',id:row.id}));
  }
 }
 return {prepare,get revision(){return JSON.stringify(rows);},
  update(next){
   state=next;
   rows=next.rateRois??[];
  },
  shapes:()=>rows.map(({range,color})=>({...roiShape(range),fillcolor:color,opacity:0.2,line:{color,width:2}}))
 };
}

export function rateLabel(name,masses){
 const plain=name.replaceAll('&','&amp;').replaceAll('<','&lt;');
 if(!masses)return plain;
 try{
  const {formula,charge}=parseIonLabel(name);
  lookupIon(masses,formula,charge);
  return formatComposition(formula)+'<sup>'+(charge===1?'+':charge+'+')+'</sup>';
 }catch{
  return plain;
 }
}

let masses;
async function render(state){
 if(state.rows.length&&masses===undefined){
  try{
   const response=await fetch('/nubase_4.mas20.txt');
   masses=response.ok?parseNubase(await response.text()):null;
  }catch{
   // Keep the meter usable with literal names if the mass table is unavailable.
   masses=null;
  }
 }
 const rows=state.rows;
 const footer=document.querySelector('footer');
 if(!footer)return;
 footer.textContent=state?.error?'Stale data · '+state.error:
  !rows.length?'Ctrl-drag in the ToF plot, then right-click and choose Add ROI to rates.':
  rows.some(row=>!row.y.some(Number.isFinite))?'Waiting for comparable reads for new ROIs…':'Counting uncertainty (±1σ) · √N / elapsed seconds';
 const traces=rows.map(row=>({
  name:rateLabel(row.name,masses)+' · TAG'+row.tag,
  type:'scatter',mode:'lines+markers',line:{color:row.color},marker:{size:5},
  x:row.x.length?[...row.x]:[null],y:row.y.length?[...row.y]:[null],
  error_y:{type:'data',array:row.rateSigma,visible:true,color:row.color,thickness:1,width:3},
  customdata:row.rateSigma,
  hovertemplate:'%{y:.3f} ± %{customdata:.3f} events/s<extra>%{fullData.name}</extra>'
 }));
 return window.Plotly.react(document.querySelector('main'),traces,rateLayout(rows),{responsive:true,displaylogo:false});
}

export function rateLayout(rows){
 // Anchor the legend to the window edge so wrapped rows reserve space below the date ticks and title.
 return {
  showlegend:true,
  legend:{orientation:'h',yref:'container',y:0,yanchor:'bottom'},
  uirevision:JSON.stringify(rows.map(r=>[r.id,r.tag])),
  margin:{l:65,t:18,r:20,b:100},
  xaxis:{type:'date',automargin:true,title:{text:'Read time (UTC)',standoff:10}},
  yaxis:{title:{text:'Rate (events/s)'},rangemode:'tozero'}
 };
}

let lastToken,lastVersion;
async function refreshMeter(){
 try{
  const session=await fetch('/api/session',{cache:'no-store'});
  const {token}=await session.json();
  const headers={'X-MRTOF-Token':token};
  if(token===lastToken&&lastVersion!==undefined)headers['X-MRTOF-Rate-Version']=String(lastVersion);
  const response=await fetch('/api/mcs/roi-rates',{cache:'no-store',headers});
  const state=await response.json();
  if(!response.ok)throw Error(state.error);
  if(state.unchanged)return;
  await render(state);
  lastToken=token;
  lastVersion=state.version;
 }catch(error){
  lastVersion=undefined;
  document.querySelector('footer').textContent='Stale data · '+error.message;
 }finally{
  setTimeout(refreshMeter,2000);
 }
}

function startMeter(){
 if(typeof BroadcastChannel==='function'){
  const channel=new BroadcastChannel(meterName);
  channel.onmessage=({data})=>{
   if(data==='focus'){channel.postMessage('open');window.focus();}
  };
 }
 void refreshMeter();
}

if(typeof window!=='undefined'&&location.pathname==='/roi-rates.html'){
 // Resolve simultaneous launches from unrelated tabs where Web Locks are available.
 if(navigator.locks){
  void navigator.locks.request(meterName,{ifAvailable:true},lock=>{
   if(!lock){
    const channel=new BroadcastChannel(meterName);
    channel.postMessage('focus');
    channel.close();
    window.close();
    document.querySelector('footer').textContent='The ROI rate meter is already open.';
    return;
   }
   startMeter();
   return new Promise(resolve=>window.addEventListener('pagehide',resolve,{once:true}));
  });
 }else startMeter();
}
