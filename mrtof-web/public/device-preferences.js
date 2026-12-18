import {stepTrapVoltageText} from './trap-voltages.js';

// Version changes are independent of unsaved edits to IP and port fields.
export function createDeviceVersionController({fields,saveButton,status,request,confirmChange,onVersionSaved}) {
 const entries=Object.entries(fields);
 const saved=Object.fromEntries(entries.map(([id,{element}])=>[id,element.value]));
 let busy=false;
 function setBusy(value){
  busy=value;
  saveButton.disabled=value;
  for(const [, {element}] of entries)element.disabled=value;
 }
 function synchronize(values){
  for(const [id,{element}] of entries){
   if(typeof values?.[id]==='string'){
    saved[id]=values[id];element.value=values[id];
   }
  }
 }
 async function change(id,{element,label}){
  const previous=saved[id],value=element.value;
  if(busy){element.value=previous;return;}
  if(value===previous)return;
  const warning='Change '+label+' version from '+(previous||'unspecified')+' to '+value+'?\n\n'+
   'WARNING: An incorrect version choice can lead to unforeseen errors and possible damage to the equipment.\n\n'+
   'Confirm that this version matches the connected hardware.';
  if(!confirmChange(warning)){
   element.value=previous;
   status.textContent='Version change cancelled.';
   return;
  }
  setBusy(true);
  status.textContent='Saving '+label+' version…';
  try{
   const {devicePreferences}=await request('device-preferences',{versionChange:{field:id,value,confirmed:true}});
   if(devicePreferences?.[id]!==value)throw Error('The server did not confirm the requested version.');
   synchronize(devicePreferences);
   onVersionSaved?.(devicePreferences);
   status.textContent=label+' version saved on the server.';
  }catch(error){
   element.value=previous;
   status.textContent='Could not save '+label+' version. '+error.message;
  }finally{setBusy(false);}
 }
 for(const [id,field] of entries)field.element.addEventListener('change',()=>change(id,field));
 return {setBusy,synchronize};
}

export function stepSourcePort(value,caret,direction){
 if(!value)return direction>0?{value:'1',caret:1}:{value,caret};
 const next=stepTrapVoltageText(value,caret,direction);
 return next && /^\d+$/.test(next.value) && +next.value>=1 && +next.value<=65535 ? next : {value,caret};
}

export function createHvSources(form,request){
 const rows=form.querySelector('#hvSourceRows');
 const primary=rows.rows[0];
 const template=primary.cloneNode(true);
 for(const field of template.querySelectorAll('[id]'))field.removeAttribute('id');
 const status=form.querySelector('#nhrStatus');
 const restore=form.querySelector('#restoreMrtofHv');
 function updateRemoval(){
  const visible=[...rows.rows].filter(row=>!row.hidden);
  for(const row of visible){
   const button=row.lastElementChild.querySelector('button');
   button.disabled=visible.length===1;
   button.title=button.disabled?'Keep at least one high-voltage source.':'Remove source';
  }
 }
 function setup(row){
  const [name,ip,port]=row.querySelectorAll('input');
  const remove=row.querySelector('button');
  const version=row.querySelector('select');
  let previous=version.value;
  const check=document.createElement('button');
  check.type='button';
  check.textContent='Read NHR';
  version.after(check);
  function updateVersion(){
   previous=version.value;
   check.hidden=previous!=='Iseg NHR';
   port.placeholder=check.hidden?'5001':'5002';
   status.textContent='';
  }
  version.addEventListener('change',()=>{
   const warning=version.value==='Iseg NHR'?'Iseg NHR support is untested and may not be functional. The default bridge port is 5002. ':'';
   if(!window.confirm(warning+'An incorrect version can damage equipment. Change '+name.value+' to '+version.value+' when you save Device Preferences?')){
    version.value=previous;
    return;
   }
   updateVersion();
  });
  check.addEventListener('click',async()=>{
   const source=read().find(item=>item.id===row.dataset.source);
   check.disabled=true;
   status.textContent='Reading '+source.name+'…';
   try{
    const {identity,volts}=await request('hv/nhr-read',{source});
    status.textContent=source.name+' · '+identity+' · '+volts.map((v,i)=>'CH'+i+' '+v+' V').join(' · ');
   }catch(error){status.textContent=error.message;}
   finally{check.disabled=false;}
  });
  function labels(){
   const label=name.value.trim()||'High-voltage source';
   ip.setAttribute('aria-label',label+' IP');
   port.setAttribute('aria-label',label+' TCP port');
   row.querySelector('select').setAttribute('aria-label',label+' version');
   remove.setAttribute('aria-label','Remove '+label);
  }
  name.addEventListener('input',labels);
  port.addEventListener('keydown',event=>{
   if(!['ArrowUp','ArrowDown'].includes(event.key)||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;
   event.preventDefault();
   const next=stepSourcePort(port.value,port.selectionStart,event.key==='ArrowUp'?1:-1);
   port.value=next.value;
   port.setSelectionRange(next.caret,next.caret);
  });
  remove.addEventListener('click',()=>{
   const warning=row===primary?' Saving will clear the MRTOF Voltages connection.':'';
   if(!window.confirm('Remove “'+name.value+'” from High-Voltage Sources?'+warning))return;
   if(row===primary){
    primary.hidden=true;
    name.disabled=true;
    ip.value=port.value='';
    restore.hidden=false;
   }else row.remove();
   updateRemoval();
  });
  return ()=>{labels();updateVersion();};
 }
 const updatePrimary=setup(primary);
 updatePrimary();
 updateRemoval();
 function add(source){
  const row=template.cloneNode(true);
  row.dataset.source=source.id;
  const [name,ip,port]=row.querySelectorAll('input');
  name.value=source.name;
  ip.value=source.ip;
  port.value=source.port;
  row.querySelector('select').value=source.version;
  setup(row)();
  rows.append(row);
  return name;
 }
 function read(){
  return [...rows.rows].filter(row=>!row.hidden).map(row=>{
   const [name,ip,port]=[...row.querySelectorAll('input')].map(input=>input.value.trim());
   return {id:row.dataset.source,name,ip,port,version:row.querySelector('select').value};
  });
 }
 function show(sources){
  const original=sources===undefined?{name:'MRTOF HV'}:sources.find(source=>source.id==='mrtof');
  primary.hidden=!original;
  restore.hidden=!!original;
  const name=primary.querySelector('input');
  name.disabled=!original;
  name.value=original?.name??'MRTOF HV';
  updatePrimary();
  rows.replaceChildren(primary);
  for(const source of sources??[])if(source.id!=='mrtof')add(source);
  updateRemoval();
 }
 restore.addEventListener('click',()=>{
  restore.hidden=true;
  const name=primary.querySelector('input');
  name.disabled=false;
  primary.hidden=false;
  updateRemoval();
  name.select();
 });
 form.querySelector('#addHvSource').addEventListener('click',()=>{
  const names=read().map(source=>source.name.toLowerCase());
  let n=1;
  while(names.includes('hv source '+n))n++;
  const id=Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
  add({id,name:'HV Source '+n,ip:'',port:'',version:'Schury V1'}).select();
  updateRemoval();
 });
 return {show,read};
}
