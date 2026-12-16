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
