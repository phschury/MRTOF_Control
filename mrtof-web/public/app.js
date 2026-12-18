import {configureTransferScan} from './transfer-section.js';
import {initializeTrapScans,bindTrapKeys,bindAmplitudeInput,bindFrequencyInput} from './trap-voltages.js';
import {afgDecimalValue,afgNames,afgConfiguration,afgStatus,formatAfgDecimal,populateAfgInputs} from './afg-status.js';
import { acquisitionTimingOverrides, calibratedNoLapTime } from './acquisition.js';
import {basicTimingSlots,vetoTimingSlots} from './calculator.js';
import {durationsFromTicks,roundTimingInput} from './durations.js';
import {chartFromReadback} from './readback.js';
import {plotTiming} from './timing-plot.js';
import {renderFpgaTimings} from './timing-table.js';
import {createDeviceVersionController,createHvSources} from './device-preferences.js';
import {acquisitionNumber} from './acquisition-numbers.js';
const $=id=>document.getElementById(id);
const controlClient=Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
const pages=[...document.querySelectorAll('[data-page]')];
const tabs=[...document.querySelectorAll('.system-tabs a')];

const defaultPage=pages.find(section=>!section.hidden);
function showPage(){
 const requested=location.hash.slice(1);
 const page=pages.find(section=>section.dataset.page===requested)??defaultPage;
 const pageWasHidden=page.hidden;
 const timingWasHidden=page.dataset.page==='timing-controls'&&pageWasHidden;
 for(const section of pages)section.hidden=section!==page;
 for(const tab of tabs){
  if(tab.hash==='#'+page.dataset.page)tab.setAttribute('aria-current','page');
  else tab.removeAttribute('aria-current');
 }
 if(pageWasHidden){
  $('systemContent').scrollTop=0;
  if(page.dataset.page==='trap-voltages' && !$('scanBanner').hidden)
   $('trapScanSettings').scrollIntoView({block:'start'});
 }
 if(timingWasHidden)window.dispatchEvent(new Event('resize'));
}
window.addEventListener('hashchange',showPage);
showPage();

$('configureMF').addEventListener('click',()=> $('massFilterDialog').showModal());

const connectionFields={
 ip:'mrtof.deviceIP',
 port:'mrtof.fpgaPort',
 mrtofHvIP:'mrtof.mrtofHvIP',
 mrtofHvPort:'mrtof.mrtofHvPort',
 dacIP:'mrtof.dacIP',
 dacPort:'mrtof.dacPort',
 steererIP:'mrtof.steererIP',
 steererPort:'mrtof.steererPort',
 mcsIP:'mrtof.mcsIP',
 mcsPort:'mrtof.mcsPort',
 temperatureMonitorIP:'mrtof.temperatureMonitorIP',
 temperatureMonitorPort:'mrtof.temperatureMonitorPort',
 referenceAfgIP:'mrtof.referenceAfgIP',
 flatAfgIP:'mrtof.flatAfgIP',
 analyteAfgIP:'mrtof.analyteAfgIP',
 referenceAfgChannel:'mrtof.referenceAfgChannel',
 referenceAfgModel:'mrtof.referenceAfgModel',
 flatAfgChannel:'mrtof.flatAfgChannel',
 flatAfgModel:'mrtof.flatAfgModel',
 analyteAfgChannel:'mrtof.analyteAfgChannel',
 analyteAfgModel:'mrtof.analyteAfgModel',
 referenceAfgMaxVpp:'mrtof.referenceAfgMaxVpp',
 flatAfgMaxVpp:'mrtof.flatAfgMaxVpp',
 analyteAfgMaxVpp:'mrtof.analyteAfgMaxVpp',
 fpgaVersion:'mrtof.fpgaVersion',
 mrtofHvVersion:'mrtof.mrtofHvVersion',
 dacVersion:'mrtof.dacVersion',
 steererVersion:'mrtof.steererVersion',
 mcsVersion:'mrtof.mcsVersion',
 temperatureMonitorVersion:'mrtof.temperatureMonitorVersion',
};
const preferencesForm=$('devicePreferences');
const preferencesStatus=$('preferencesStatus');
const savePreferencesButton=preferencesForm.querySelector('button[type="submit"]');
const preferenceIDs=Object.keys(connectionFields);
const connectionIDs=preferenceIDs.filter(id=>!id.endsWith('Version'));
const hvSources=createHvSources(preferencesForm,request);
const preferenceValues=()=>({
 ...Object.fromEntries(connectionIDs.map(id=>[id,$(id).value.trim()])),
 hvSources:hvSources.read(),
});
const versionLabels={fpgaVersion:'FPGA',dacVersion:'16-ch DAC',steererVersion:'Steerer',mcsVersion:'MCS'};
const scans=initializeTrapScans(document.querySelector('[data-page="trap-voltages"]'));
const versionController=createDeviceVersionController({
 onVersionSaved:scans.setPreferences,
 fields:Object.fromEntries(Object.entries(versionLabels).map(([id,label])=>[id,{element:$(id),label}])),
 saveButton:savePreferencesButton,status:preferencesStatus,request,confirmChange:message=>window.confirm(message),
});
versionController.setBusy(true);

function updateAfgChannels(){
 for(const trap of Object.keys(afgNames)){
  $(trap+'AfgChannel').disabled=$(trap+'AfgModel').value!=='GW Instek AFG-30xx';
 }
}
for(const trap of Object.keys(afgNames)){
 $(trap+'AfgModel').addEventListener('change',updateAfgChannels);
}
const afgOutput=$('afgReadback');
const afgSources=new Map();
let afgRevision=0, afgConfig, afgReadings={};
const phaseInput=$('flat-phase');
const phaseStatus=$('phaseStatus');
let phasePending=false;
function phaseValue(){
 const text=phaseInput.value.trim();
 return /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text)?Number(text):NaN;
}
function markPhase(){
 phaseInput.classList.toggle('trap-voltage-dirty',phaseInput.value!==''&&phaseValue()!==afgReadings.flat?.phaseDeg);
}
phaseInput.addEventListener('input',()=>{
 markPhase();
 phaseStatus.textContent='';
});
bindTrapKeys(phaseInput,async()=>{
 if(phasePending||$('afgRead').disabled)return;
 const phaseDeg=phaseValue();
 if(!Number.isFinite(phaseDeg)||Math.abs(phaseDeg)>360){
  phaseStatus.textContent='Enter a phase between −360° and 360°.';
  return;
 }
 if(!phaseInput.classList.contains('trap-voltage-dirty'))return;
 const revision=afgRevision;
 phasePending=true;
 $('afgRead').disabled=true;
 phaseStatus.textContent='Setting flat trap burst phase…';
 try{
  const result=await request('afg/phase',{phaseDeg,configuration:afgConfig});
  if(revision!==afgRevision)return;
  if(result.mode==='simulation'){
   phaseStatus.textContent='Simulation mode. Phase was not sent to hardware.';
   return;
  }
  if(result.configuration!==afgConfig||result.readings?.flat?.phaseDeg!==phaseDeg)throw Error('Unexpected phase readback.');
  showAfgReadings(result);
  phaseStatus.textContent='Flat trap burst phase verified at '+phaseDeg+'°.';
 }catch(error){
  if(revision===afgRevision)phaseStatus.textContent='Phase not verified. '+error.message;
 }finally{
  phasePending=false;
  $('afgRead').disabled=false;
 }
});
function compareAfgs(){
 const errors=[];
 for(const [trap,name] of Object.entries(afgNames)){
  const frequency=$(trap+'-frequency'), amplitude=$(trap+'-v-afg');
  const status=afgStatus(afgReadings[trap],afgDecimalValue(frequency.value),afgDecimalValue(amplitude.value));
  frequency.classList.toggle('afg-mismatch',status.frequency);
  amplitude.classList.toggle('afg-mismatch',status.amplitude);
  if(status.error)errors.push(name+' AFG: '+status.error);
 }
 $('afgErrors').textContent=errors.join(' · ');
}
document.querySelector('.trap-rf-controls').addEventListener('input',compareAfgs);
document.querySelector('.trap-rf-controls').addEventListener('change',compareAfgs);
function applyAfgLimits(values){
 const next=afgConfiguration(values);
 if(afgConfig===next){scans.setPreferences(values);return;}
 phaseStatus.textContent='';
 afgConfig=next;
 afgReadings={};
 compareAfgs();
 afgRevision++;
 afgOutput.replaceChildren();
 for(const trap of Object.keys(afgNames)){
  const field=$(trap+'-v-afg');
  const source=JSON.stringify(['IP','Channel','Model'].map(key=>values[trap+'Afg'+key]));
  if(afgSources.get(trap)!==source){
   $(trap+'-frequency').value='';
   field.value='';
   if(trap==='flat')$('flat-phase').value='';
   afgSources.set(trap,source);
  }
  const limit=values[trap+'AfgMaxVpp'];
  field.disabled=!(Number(limit)>0);
  field.setCustomValidity('');
  field.max=limit||'';
  field.title=field.disabled?'Save a positive Max Set Value in Preferences to enable entry.':'Local only. Maximum '+limit+' Vpp. Up/Down adjusts at most 10 mV per step.';
  if(field.disabled||afgDecimalValue(field.value)>Number(limit))field.value='';
 }
 markPhase();
 scans.setPreferences(values);
}
applyAfgLimits({});
for(const trap of Object.keys(afgNames)){
 bindFrequencyInput($(trap+'-frequency'),()=>{compareAfgs();scans.frequencyReady();});
 bindAmplitudeInput($(trap+'-v-afg'),compareAfgs);
}
$('afgRead').addEventListener('click',async()=>{
 const revision=afgRevision;
 $('afgRead').disabled=true;
 afgOutput.textContent='Reading AFGs…';
 try{
  const snapshot=await request('afg/read',{explicitRead:true});
  if(revision!==afgRevision)return;
  if(snapshot.mode==='simulation')afgOutput.textContent='Simulation mode. No AFGs contacted.';
  else showAfgReadings(snapshot,true);
 }catch(error){
  if(revision===afgRevision)afgOutput.textContent=error.message;
 }finally{$('afgRead').disabled=false;}
});
function showAfgReadings({configuration,readings},refresh=false){
  if(configuration!==afgConfig)return;
  for(const [trap,data] of Object.entries(readings)){
   populateAfgInputs(trap,data,$,refresh);
  }
  scans.frequencyReady();
  afgReadings=readings;
  markPhase();
  if(refresh)phaseStatus.textContent='';
  compareAfgs();
  afgOutput.textContent=Object.keys(readings).length?'':'Configure the function generators in Preferences.';
  for(const [trap,data] of Object.entries(readings)){
   const row=document.createElement('div');
   const units={VPP:'Vpp',VRMS:'Vrms',DBM:'dBm'};
   const parts=data.error?[data.error]:[
    data.waveform,
    data.frequencyHz===null?null:formatAfgDecimal(data.frequencyHz/1e6)+' MHz',
    data.amplitude===null?null:data.amplitude+' '+units[data.amplitudeUnit],
    data.outputActive===undefined?'Output unknown':data.outputActive?'Output on':'Output off',
    data.burst?'Burst on':'Burst off',
    data.phaseDeg===null?null:'Phase '+data.phaseDeg+'°',
    data.warning,
   ];
   row.textContent=afgNames[trap]+' CH'+data.channel+' · '+parts.filter(Boolean).join(' · ');
   if(data.error||data.warning)row.dataset.warning='true';
   afgOutput.append(row);
  }
}
function showDevicePreferences(values){

 applyAfgLimits(values);
 for(const id of preferenceIDs)if(typeof values[id]==='string')$(id).value=values[id];
 hvSources.show(values.hvSources);
 updateAfgChannels();
 versionController.synchronize(values);
}

async function saveDevicePreferences(importBrowserSettings=false){
 versionController.setBusy(true);
 const submitted=preferenceValues();
 try{
  const {devicePreferences}=await request('device-preferences',{devicePreferences:submitted,importBrowserSettings});
  if(JSON.stringify(preferenceValues())===JSON.stringify(submitted))showDevicePreferences(devicePreferences);
  else {applyAfgLimits(devicePreferences);versionController.synchronize(devicePreferences);}
  preferencesStatus.textContent='Device preferences saved on the server.';
 }catch(error){
  preferencesStatus.textContent='Could not save device preferences. '+error.message;
 }finally{
  versionController.setBusy(false);
 }
}
preferencesForm.addEventListener('submit',event=>{
 event.preventDefault();
 if(!savePreferencesButton.disabled)void saveDevicePreferences();
});

const session=await(await fetch('/api/session')).json();
scans.setTimeZone(session.nodeTimeZone);
configureTransferScan({timeZone:session.nodeTimeZone});
const scanToggle=$('scanToggle'),scanStop=$('scanStop'),scanStatus=$('scanStatus');
const simulation=session.mode==='SIMULATION';
let scanState,scanPending=false,acquisitionPath;
export function updateScanFolder(path){
 acquisitionPath=path;
 configureTransferScan({folder:path,platform:session.nodePlatform});
 if(!scanState?.running)scans.setFolder(path,session.nodePlatform);
}

function lockScanControls(locked){
 if(locked){
  for(const dialog of document.querySelectorAll('dialog[open]'))dialog.close();
  // Lock containers so independently disabled inputs retain their original state.
  const targets=document.querySelectorAll(
   '.mcs-spectrum-panel, .system-page:not([data-page="trap-voltages"]), '+
   '[data-page="trap-voltages"] > :not(#trapScanSettings):not(.trap-footer), '+
   '.trap-footer > :not(.trap-actions), #trapDefineDac, '+
   '#trapScanSettings > :not(.scan-run):not(.scan-axes):not(#scanPlot):not(#scanMenu)');
  for(const target of targets){
   if(target.inert)continue;
   target.inert=true;
   target.dataset.scanLocked='';
  }
 }else{
  for(const target of document.querySelectorAll('[data-scan-locked]')){
   target.inert=false;
   delete target.dataset.scanLocked;
  }
 }
}

const scanClockOffset=session.serverTimeMs-Date.now();
let estimateTimer;
function showScanEstimate(){
 const end=scanState.estimatedEndMs;
 if(!end){
  $('scanEstimate').textContent=scanState.running?scanState.phase:'';
  return;
 }
 const seconds=Math.max(1,Math.ceil((end-Date.now()-scanClockOffset)/1000));
 const time=[Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60]
  .map(n=>String(n).padStart(2,'0')).join(':');
 $('scanEstimate').textContent='Est. remaining '+time;
}

function showScan(state){
 if(scanState && state.revision<=scanState.revision)return;
 const running=state.running;
 $('scanBanner').hidden=!running;
 if(state.configuration && state.id!==scanState?.id)scans.restore(state.configuration);
 if(running!==Boolean(scanState?.running)){
  lockScanControls(running);
  if(running && location.hash!=='#trap-voltages'){
   history.replaceState(history.state,'','#trap-voltages');
   showPage();
  }
  scans.setRunning(running);
 }
 scanState=state;
 clearInterval(estimateTimer);
 showScanEstimate();
 if(running)estimateTimer=setInterval(showScanEstimate,1000);
 scans.setProgress(state);
 $('scanCountdown').textContent=state.remaining!=null?' · '+state.remaining+' s':'';
 scanToggle.textContent=running?'Stop Scan':'Start Scan';
 scanToggle.dataset.running=String(running);
 scanStatus.dataset.error='false';
 if(running){
  $('scanProgress').textContent=state.mode+' · '+state.label+' · '+state.value+' '+state.unit+
    ' · '+state.point+' / '+state.count;
  scanStatus.textContent=state.phase+' · Acquisition and scan settings locked. Plot axes remain adjustable.';
 }else{
  if(acquisitionPath!==undefined)scans.setFolder(acquisitionPath,session.nodePlatform);
  const restored=Number.isFinite(state.value)?' · Restored '+state.label+' to '+state.value+' '+state.unit:'';
  scanStatus.textContent=state.reason ? 'Scan '+state.reason+restored+(state.path?' · '+state.path:'') :
   (simulation?'Simulation · Writes simulated data to file.':'Live scan · Changes hardware and restores the initial setting.');
 }
 if(state.alert){
  scanStatus.dataset.error='true';
  scanStatus.textContent=state.alert;
  if(state.revision>session.scan.revision)window.alert(state.alert);
 }
}

async function toggleScan(){
 if(scanPending)return;
 scanPending=true;
 scanToggle.disabled=scanStop.disabled=true;
 try{
  const state=scanState.running?await request('scan/stop',{id:scanState.id}):
    await request('scan/start',{...scans.configuration(simulation),live:!simulation});
  showScan(state);
 }catch(error){
  scanStatus.dataset.error='true';
  scanStatus.textContent=error.message;
  if(error.diagnostic?.code==='SCAN_ROI_REQUIRED')window.alert(error.message);
 }finally{
  scanPending=false;
  scanToggle.disabled=scanStop.disabled=false;
 }
}
scanToggle.addEventListener('click',toggleScan);
scanStop.addEventListener('click',()=>{if(scanState.running)void toggleScan();});
scanToggle.disabled=false;

const mountForm=$('dataServerMountForm');
const mountInput=$('dataServerMountPoint');
const checkMountButton=$('checkDataServerMount');
const saveMountButton=mountForm.querySelector('button[type="submit"]');
const mountStatus=$('dataServerMountStatus');
mountInput.value=session.dataServerMountPoint??'';
const mountBrowser=$('dataServerBrowser');
const browseMountButton=$('browseDataServerMount');
const mountLocations=$('dataServerLocations');
const homeFolderButton=$('dataServerHome');
const parentFolderButton=$('dataServerParent');
const useFolderButton=$('useDataServerFolder');
const folderList=$('dataServerFolders');
const folderPath=$('dataServerFolderPath');
const browseStatus=$('dataServerBrowseStatus');
let selectedFolder;
let checkedMount;
async function browseMount(path){
 selectedFolder=null;
 folderList.replaceChildren();
 mountLocations.disabled=true;
 homeFolderButton.disabled=true;
 parentFolderButton.disabled=true;
 useFolderButton.disabled=true;
 folderPath.textContent='';
 browseStatus.textContent='Reading directories on the Node server…';
 try{
  const result=await request('data-server-mount',{mountPoint:path,browse:true});
  selectedFolder=result;
  folderPath.textContent=result.directory;
  browseStatus.textContent=[
   result.mount?result.mount.source+' · '+result.mount.type+' · '+result.mount.target:'',
   result.writable?'Writable by Node':'Read-only for Node',
   result.truncated?'Showing the first 500 folders':'',
  ].filter(Boolean).join(' · ');
  mountLocations.replaceChildren(new Option('Choose a location',''),
   ...result.locations.map(location=>new Option(location.label,location.path)));
  for(const folder of result.folders){
   const item=document.createElement('li');
   const button=document.createElement('button');
   button.type='button';
   button.textContent=folder.name;
   button.addEventListener('click',()=>void browseMount(folder.path));
   item.append(button);
   folderList.append(item);
  }
  parentFolderButton.disabled=!result.parent;
  useFolderButton.disabled=!result.writable;
 }catch(error){
  browseStatus.textContent=error.message;
 }finally{
  mountLocations.disabled=false;
  homeFolderButton.disabled=false;
 }
}
browseMountButton.addEventListener('click',()=>{
 mountBrowser.showModal();
 void browseMount(mountInput.value.trim());
});
mountLocations.addEventListener('change',()=>{
 if(mountLocations.value)void browseMount(mountLocations.value);
});
parentFolderButton.addEventListener('click',()=>void browseMount(selectedFolder.parent));
homeFolderButton.addEventListener('click',()=>void browseMount(''));
useFolderButton.addEventListener('click',()=>{
 mountInput.value=selectedFolder.directory;
 checkedMount={mountPoint:selectedFolder.directory,mount:selectedFolder.mount};
 mountStatus.textContent='Folder selected. Save mount point to use it for PNGs.';
 mountBrowser.close();
});
browseMountButton.disabled=false;
const nasDialog=$('connectNasDialog');
const nasForm=$('connectNasForm');
const nasStatus=$('connectNasStatus');
const nasCancel=$('cancelConnectNas');
const nasSubmit=nasForm.querySelector('button[type="submit"]');
const nasPassword=nasForm.elements.namedItem('password');
nasForm.hidden=!session.nasConnectAvailable;
$('connectNasHelp').hidden=!!session.nasConnectAvailable;
$('openConnectNas').addEventListener('click',()=>nasDialog.showModal());
nasDialog.addEventListener('close',()=>{nasPassword.value='';});
nasDialog.addEventListener('cancel',event=>{
 if(nasSubmit.disabled)event.preventDefault();
});
nasForm.addEventListener('submit',async event=>{
 event.preventDefault();
 if(!session.nasConnectAvailable||nasSubmit.disabled)return;
 const details=Object.fromEntries(new FormData(nasForm));
 nasPassword.value='';
 nasSubmit.disabled=true;
 nasCancel.disabled=true;
 nasStatus.textContent='Connecting to the SMB share from the Pi…';
 try{
  const {mountPoint}=await request('connect-nas',details);
  nasStatus.textContent='';
  nasDialog.close();
  mountBrowser.showModal();
  await browseMount(mountPoint);
 }catch(error){
  nasStatus.textContent=error.message;
 }finally{
  nasSubmit.disabled=false;
  nasCancel.disabled=false;
 }
});
async function checkOrSaveMount(checkOnly){
 const mountPoint=mountInput.value.trim();
 checkMountButton.disabled=true;
 saveMountButton.disabled=true;
 mountStatus.textContent=checkOnly?'Checking directory on the Node server…':'Saving mount point…';
 try{
  const expectedMount=checkedMount?.mountPoint===mountPoint?checkedMount.mount:null;
  const result=await request('data-server-mount',{mountPoint,checkOnly,expectedMount});
  if(checkOnly)checkedMount={mountPoint,mount:result.mount};
  mountStatus.textContent=checkOnly?(result.mount
   ?'Writable on '+result.mount.source+' ('+result.mount.type+').':'The Node server can write to this directory.')
   :mountPoint?'Data server mount point saved.':'Data server mount point cleared.';
 }catch(error){
  mountStatus.textContent=error.message;
 }finally{
  checkMountButton.disabled=false;
  saveMountButton.disabled=false;
 }
}
checkMountButton.addEventListener('click',()=>void checkOrSaveMount(true));
mountForm.addEventListener('submit',event=>{
 event.preventDefault();
 if(!saveMountButton.disabled)void checkOrSaveMount(false);
});
checkMountButton.disabled=false;
saveMountButton.disabled=false;
const timingReferenceForm=$('timingReference');
if(session.timingReference){
 for(const field of timingReferenceForm.elements){
  if(Object.hasOwn(session.timingReference,field.name))field.value=session.timingReference[field.name];
 }
}
const {noLapTime,bValue,referenceLaps,referenceTime}=timingReferenceForm.elements;
function updateNoLapTime(){
 const expected=calibratedNoLapTime({
  referenceTime:acquisitionNumber(referenceTime.value),
  referenceLaps:acquisitionNumber(referenceLaps.value),
  bValue:acquisitionNumber(bValue.value),
 });
 noLapTime.value=Number.isFinite(expected)?String(Number(expected.toFixed(8))):'';
}
timingReferenceForm.addEventListener('input',updateNoLapTime);
updateNoLapTime();
timingReferenceForm.addEventListener('submit',event=>event.preventDefault());
if(session.devicePreferences){
 showDevicePreferences(session.devicePreferences);
 preferencesStatus.textContent='Device preferences loaded from the server.';
}else{
 let foundBrowserSettings=false;
 try{
  for(const id of connectionIDs){
   const saved=localStorage.getItem(connectionFields[id]);
   if(saved!==null){
    $(id).value=saved;
    foundBrowserSettings=true;
   }
  }
 }catch{ /* Browser storage may be disabled. */ }
 updateAfgChannels();
 if(foundBrowserSettings)await saveDevicePreferences(true);
}
versionController.setBusy(false);
$('mode').textContent=session.mode;
showScan(session.scan);
const readbackStorageKey='mrtof.lastReadback';

let current=null,writeReady=false,stageID=null,stagedSnapshot=null,busy=false;
let readTimings={};
let durationRevision=0;
const buttons=['readServer','saveToFile','testTiming','readFPGAButton','writeFPGAButton','activate'];
const lptRoles=[$('rqtRole'),$('fqtRole')];
const target=()=>({ip:$('ip').value.trim(),port:Number($('port').value)});
const snapshot=()=>JSON.stringify({...target(),parameters:parameters()});
let loadedShunting=null;
let legacyMa;
let savedRfWait;
const rfWait=$('rf2acc');
const alignRF=$('alignRF');
const durationInputs=[...$('durations').elements].filter(input=>input.tagName==='INPUT'&&input.name&&input!==alignRF);
const editableInputs=[$('ip'),$('port'),...durationInputs];

function stepAtDigit(value,index,step,input){
 const isAddress=input.id==='ip';
 const pattern=isAddress?/[0-9]+/g:/[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)/g;
 const part=Array.from(value.matchAll(pattern)).find(match=>index>=match.index&&index<match.index+match[0].length);
 if(!part)return {value,shift:0};
 const [original]=part;
 const end=part.index+original.length;
 const places=BigInt(value.slice(index+1,end).replace(/\D/g,'').length);
 const decimal=original.indexOf('.');
 const fraction=decimal<0?0:original.length-decimal-1;
 const digits=original.replace('.','');
 const isNanosecondDigit=input.name&&input.name!=='FTrfclk'&&decimal>=0&&index-part.index-decimal===3;
 const result=BigInt(digits)+BigInt(isNanosecondDigit?5*step:step)*10n**places;
 if(isAddress&&result<0n)return {value,shift:0};
 const sign=result<0n?'-':original.startsWith('+')?'+':'';
 const width=Math.max(fraction+1,digits.replace(/^[+-]/,'').length);
 const magnitude=(result<0n?-result:result).toString().padStart(width,'0');
 const point=magnitude.length-fraction;
 const replacement=sign+(decimal<0?magnitude:magnitude.slice(0,point)+'.'+magnitude.slice(point));
 return {value:value.slice(0,part.index)+replacement+value.slice(end),shift:replacement.length-original.length};
}

function editDigit(event){
 if(event.altKey||event.ctrlKey||event.metaKey||event.shiftKey||event.isComposing)return;
 const {key,currentTarget:input}=event;
 if(key!=='ArrowUp'&&key!=='ArrowDown')return;
 const value=input.value;
 const position=input.selectionStart;
 const index=value.slice(0,position).search(/[0-9][^0-9]*$/);
 event.preventDefault();
 const step=key==='ArrowUp'?1:-1;
 if(index<0&&value!=='')return;
 if(value===''){
  input.value=input.id==='ip'&&step<0?'9':String(step);
  input.setSelectionRange(input.value.length,input.value.length);
 }else{
  const updated=stepAtDigit(value,index,step,input);
  if(updated.value===value)return;
  input.value=updated.value;
  input.setSelectionRange(position+updated.shift,position+updated.shift);
 }
 input.dispatchEvent(new Event('input',{bubbles:true}));
}
for(const input of editableInputs){
 input.addEventListener('keydown',editDigit);
 input.addEventListener('input',()=>input.classList.add('pending-write'));
}

function numericValue(input){
 const value=input.value.trim();
 if(value==='')return null;
 return /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)?Number(value):NaN;
}

function roundDurationEdit(input){
 const value=numericValue(input);
 const rounded=roundTimingInput(input.name,value);
 if(!Object.is(rounded,value)){
  input.value=String(rounded);
  input.dispatchEvent(new Event('input',{bubbles:true}));
 }
}

function shuntingCycles(delay,frequency){
 return Number.isFinite(delay)&&Number.isFinite(frequency)&&frequency>0 ? delay*frequency : null;
}
function updateShuntingCycles(){
 const delay=numericValue($('shuntingDelay'));
 const frequency=numericValue($('FTrfclk'));
 const cycles=shuntingCycles(delay,frequency);
 $('shuntingCycles').value=Number.isFinite(cycles) ? Number(cycles.toPrecision(12)) : '';
}
// Matrix rows keep their species labels. The calculator and FPGA use physical trap names.
function swapLptDurations(fields){
 const swapped={...fields};
 for(const phase of ['acc','cool','eje','thru']){
  const rear='rQT'+phase,front='fQT'+phase;
  delete swapped[rear];
  delete swapped[front];
  if(Object.hasOwn(fields,front))swapped[rear]=fields[front];
  if(Object.hasOwn(fields,rear))swapped[front]=fields[rear];
 }
 return swapped;
}
function parameters(){
 const matrix=Object.fromEntries(durationInputs.map(input=>[input.name,numericValue(input)]));
 const swapLptRoles=lptRoles[0].value==='reference';
 const fields=swapLptRoles ? swapLptDurations(matrix) : matrix;
 const {shuntingDelay,FTrfclk,vetoR,vetoT,...rest}=fields;
 // Keep the exact saved cycle value when the displayed delay and frequency still match it.
 const cycles=loadedShunting?.delay===shuntingDelay&&loadedShunting.frequency===FTrfclk
  ? loadedShunting.cycles
  : shuntingCycles(shuntingDelay,FTrfclk);
 return {...rest,Ma:legacyMa,FTrfclk,rfoff2eje:cycles,alignRF:alignRF.checked,
  ...(swapLptRoles ? {swapLptRoles:true} : {}),
  ...(vetoR===null&&vetoT===null ? {} : {vetoR,vetoT})};
}
function validateTimingInputs(parameters){
 const problems=[];
 const vetoEnabled=Object.hasOwn(parameters,'vetoR');
 for(const input of durationInputs){
  const name=input.name;
  if(!vetoEnabled&&(name==='vetoR'||name==='vetoT'))continue;
  const value=numericValue(input);
  const invalidFrequency=name==='FTrfclk'&&Number.isFinite(value)&&value<=0;
  if(Number.isFinite(value)&&!invalidFrequency)continue;
  const labelIDs=input.getAttribute('aria-labelledby');
  const label=labelIDs
   ? labelIDs.split(/\s+/).map(id=>$(id).textContent.trim()).join(' ')
   : input.labels[0]?.textContent.trim();
  const field=label&&label!==name ? `${label} (${name})` : name;
  const reason=invalidFrequency ? 'must be greater than zero'
   : value===null ? 'blank' : `"${input.value}" is not a finite number`;
  problems.push(`${field} (${reason})`);
 }
 if(!Number.isFinite(parameters.Ma))problems.push('Legacy parameter Ma (missing or invalid in the loaded settings)');
 const delay=numericValue($('shuntingDelay'));
 if(!Number.isFinite(parameters.rfoff2eje)&&Number.isFinite(delay)&&parameters.FTrfclk>0&&Number.isFinite(parameters.FTrfclk)){
  problems.push('RF cycles (rfoff2eje) (Shunting delay × FT Freq. is outside the numeric range)');
 }
 if(problems.length){
  throw Error('Check these Timing Controls values. '+problems.join(', ')+'.');
 }
}
function gate(){for(const name of buttons)$(name).disabled=busy; $('writeFPGAButton').disabled=busy||!writeReady; $('activate').disabled=busy||!stageID;}
function invalidate(){
 durationRevision++;
 writeReady=false;
 stageID=null;
 stagedSnapshot=null;
 gate();
}
function message(text,{error=false}={}){$('status').textContent=text;$('status').dataset.error=String(error);}
async function request(path,body){
 let res;try{res=await fetch('/api/'+path,body?{method:'POST',headers:{'Content-Type':'application/json','X-MRTOF-Token':session.token,'X-MRTOF-Client':controlClient},body:JSON.stringify(body)}:{});}catch{throw Error('Cannot reach the Node.js web server. Check its terminal, restart it if needed, then refresh this page.');}
 let data;try{data=await res.json();}catch{throw Error(`Web server returned HTTP ${res.status} with an unreadable response.`);}
 if(!res.ok){const error=Error(data.error||`HTTP ${res.status}`);error.diagnostic=data;throw error;}return data;
}
async function action(fn){if(busy)return;busy=true;gate();try{await fn();}catch(e){stageID=null;message(e.message,{error:true});}finally{busy=false;gate();applyQueuedTiming();}}
export const acquisitionDefaults = session.acquisitionDefaults ?? {};
export function saveAcquisitionDefault(name,value) {
 return request('acquisition/default',{name,value});
}
export const scaledTimingWarning = session.scaledTimingWarning === true;
export function saveTimingReference(timingReference) {
 return request('timing-reference',{timingReference,scaledFromReference:true});
}
export function mcsAcquisitionAvailable() {
 return session.mode==='LIVE HARDWARE';
}
function mcsAcquisitionRequest(setup, settings, tags) {
 const input=parameters();
 const {overrides}=acquisitionTimingOverrides(input,settings,tags);
 return {setup,timing:{...target(),parameters:{...input,...overrides}}};
}
export function requestMcsHeaderPreview(setup, settings, tags) {
 return request('mcs/header-preview',mcsAcquisitionRequest(setup,settings,tags));
}
export async function requestMcsAcquisition(setup, settings, tags, snapshot) {
 const body=mcsAcquisitionRequest(setup,settings,tags);
 stageID=null;stagedSnapshot=null;gate();
 return request('mcs/start',{...body,exec:true,panelPng:await snapshot});
}
export function requestMcsState() {
 return request('mcs/state',{});
}
export function requestMcsStop(fallback) {
 return request('mcs/stop',{fallback});
}
function table(parent,values){parent.replaceChildren();for(const [name,value]of Object.entries(values)){const row=document.createElement('div');row.className='timing-param';for(const text of [name,value==null?'—':value.toFixed(3)]){const p=document.createElement('p');p.textContent=text;row.append(p);}parent.append(row);}}
const chart=$('chart');

function showAcquisitionTimingParameters(container, overrides) {
 const form=$('durations');
 const panel=document.createElement('div');
 panel.className='panel acquisition-duration-preview';
 for(const child of form.children)panel.append(child.cloneNode(true));
 for(const element of panel.querySelectorAll('[id]'))element.id='acquisition-preview-'+element.id;
 for(const attribute of ['for','aria-labelledby']){
  for(const element of panel.querySelectorAll(`[${attribute}]`)){
   element.setAttribute(attribute,element.getAttribute(attribute).split(/\s+/)
    .map(id=>'acquisition-preview-'+id).join(' '));
  }
 }
 for(const input of panel.querySelectorAll('input')){
  const original=$(input.id.slice('acquisition-preview-'.length));
  const overridden=Object.hasOwn(overrides,input.name);
  input.value=overridden?overrides[input.name]:original.value;
  input.checked=original.checked;
  input.readOnly=true;
  if(input.type==='checkbox')input.disabled=true;
  input.classList.remove('pending-write','unrecovered');
  if(overridden)input.classList.add('acquisition-timing-override');
 }
 for(const select of panel.querySelectorAll('select')){
  const original=$(select.id.slice('acquisition-preview-'.length));
  select.replaceWith(original.selectedOptions[0].textContent);
 }
 container.replaceChildren(panel);
}

export async function previewAcquisitionTiming(settings,tags,container,previewChart,edges) {
 const input=parameters();
 const {overrides,fallback}=acquisitionTimingOverrides(input,settings,tags);
 showAcquisitionTimingParameters(container,overrides);
 const data=await request('timing-preview',{parameters:{...input,...overrides}});
 table(edges,data.timings);
 if(previewChart.closest('dialog').open){
  await plotTiming(previewChart,timingDiagram(data,data.mapping),'acquisition-preview');
 }
 return fallback;
}

async function display(data){
 await plotTiming(chart,timingDiagram(data,data.mapping),'user-defined',lptRoles);
 $('chartTitle').textContent='Timing Signal (User Defined)';
 const alignment=data.parameters.alignRF ? 'FT RF bursts aligned in both TAGs. ' : '';
 const veto=Object.hasOwn(data.parameters,'vetoR') ? 'Veto shows both programmed windows. ' : '';
 $('chartNote').textContent=alignment+'Preview routes both pulses to BN. '+veto+'FPGA output routing and polarity are set on the device.';
 current=data;
 renderFpgaTimings($('fpgaTimings'),readTimings,data.timings);
}
const chartRowOrder=[
 'FT eje (NIM)','FT eje (TTL)','TAG',
 'rQT A','rQT B','FT A','FT B','fQT A','fQT B',
 'FT RF','DT','MT eje','MT inj','BN','MF','Veto',
];
const chartStyle=getComputedStyle(chart);
const phaseColors=['accumulate','cool','transfer'].map(phase=>chartStyle.getPropertyValue(`--phase-${phase}`).trim());
function timingDiagram(data,mapping){
 const ticks=data.ticks,period=ticks[0];
 const timingTicks=Object.fromEntries(mapping.map((name,index)=>[name,ticks[index]]));
 const outputs=[...data.outputs].sort((a,b)=>chartRowOrder.indexOf(a.name)-chartRowOrder.indexOf(b.name));
 const signals=outputs.map(output=>{
  const pairs=[],mask=Number(output.value),polarity=Number(output.xorMask);
  for(let bit=0;bit<31;bit++)if((mask>>>bit)&1){
   const a=ticks[bit*2+2],b=ticks[bit*2+3];
   if(Number.isInteger(a)&&Number.isInteger(b)&&a>=0&&b>=0&&a<=period&&b<=period&&a!==b)pairs.push([a,b]);
  }
  const edges=[...new Set([0,period,...pairs.flat().filter(t=>t>0&&t<period)])].sort((a,b)=>a-b);
  const valueAt=t=>Number(pairs.some(([on,off])=>on<off?t>=on&&t<off:t>=on||t<off))^polarity;
  return {edges,valueAt};
 });
 const inCycle=t=>Number.isInteger(t)&&t>=0&&t<period;
 let origin=[timingTicks.rQT_acc,timingTicks.fQT_acc].find(inCycle);
 if(origin===undefined&&period>0){
  const ttl=signals[outputs.findIndex(output=>output.name==='FT eje (TTL)')];
  if(ttl){
   const {edges,valueAt}=ttl;
   origin=edges.slice(0,-1).find((edge,index)=>{
    const before=index===0?(edges.at(-2)+period)/2:(edges[index-1]+edge)/2;
    return valueAt(before)===0&&valueAt(edge)===1;
   });
  }
 }
 if(origin===undefined)throw Error('Flawed timing configuration: no valid chart origin');
 const wrap=t=>((t%period)+period)%period;
 const displayTick=t=>wrap(t-origin);
 const bands=[];
 const phaseSequences=[
  ['FT',['FT_acc1','FT_cool1','FT_thru1']],
  ['FT',['FT_acc2','FT_cool2','FT_thru2']],
  ['rQT',['rQT_acc','rQT_cool','rQT_eje','rQT_thru']],
  ['fQT',['fQT_acc','fQT_cool','fQT_eje','fQT_thru']],
 ];
 if(period>0)for(const [name,sequence] of phaseSequences){
  const rowA=outputs.findIndex(output=>output.name===`${name} A`);
  const rowB=outputs.findIndex(output=>output.name===`${name} B`);
  if(rowA<0||rowB<0)continue;
  const firstRow=Math.min(rowA,rowB),lastRow=Math.max(rowA,rowB);
  for(let i=0;i<sequence.length-1;i++){
   const start=timingTicks[sequence[i]],end=timingTicks[sequence[i+1]];
   if(!inCycle(start)||!inCycle(end)||start===end)continue;
   const duration=start<end?end-start:period-start+end;
   const on=displayTick(start),off=on+duration;
   bands.push({on,off:Math.min(off,period),firstRow,lastRow,color:phaseColors[i]});
   if(off>period)bands.push({on:0,off:off-period,firstRow,lastRow,color:phaseColors[i]});
  }
 }
 const rows=signals.map(({edges,valueAt},row)=>{
  const times=[...new Set([0,period,...edges.map(displayTick)])].sort((a,b)=>a-b);
  const levels=times.slice(0,-1).map((a,i)=>valueAt(wrap((a+times[i+1])/2+origin)));
  return {name:outputs[row].name,times,levels};
 });
 return {period,bands,rows};
}
function readTime(timestamp){
 const date=new Date(timestamp);
 const month=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][date.getMonth()];
 const pad=value=>String(value).padStart(2,'0');
 return `${pad(date.getDate())}-${month}-${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
const readMapping=[...basicTimingSlots,...vetoTimingSlots];
function readTimingValues(ticks,reference){
 const values=Object.fromEntries(Object.keys(reference.timings).map(name=>[name,null]));
 readMapping.forEach((name,i)=>{values[name]=ticks[i]/200;});
 return values;
}
async function showReadback({words,ip,port,mode,timestamp},reference,remembered=false){
 const readback=chartFromReadback(words,reference.outputs);
 const label=`${ip}:${port}`;
 await plotTiming(chart,timingDiagram(readback,readMapping),'fpga:'+label,lptRoles);
 $('chartTitle').textContent=remembered?'Timing Signals (Remembered)':'Timing Signals (Read back)';
 $('chartNote').textContent=`Timing registers, output masks and XOR polarity read from ${label} (${mode}). Staged memory; active output state is not verified.`;
 $('readStatus').textContent=`Last read from ${ip} at ${readTime(timestamp)}`;
 readTimings=readTimingValues(readback.ticks,reference);
 renderFpgaTimings($('fpgaTimings'),readTimings,reference.timings);
 return readback;
}
async function restoreReadback(reference){
 try{
  const saved=JSON.parse(localStorage.getItem(readbackStorageKey));
  if(!saved||saved.mode!==session.mode||typeof saved.ip!=='string'||!Number.isFinite(saved.timestamp)||
     !Number.isFinite(new Date(saved.timestamp).getTime())||saved.timestamp<(reference.lastSentAt??0))return null;
  const readback=await showReadback(saved,reference,true);
  return durationsFromTicks(readback.ticks);
 }catch{return false;}
}
async function saveToFile(){
 requireSavedRfWait();
 const before=snapshot();
 const data=await request('save',{parameters:parameters()});
 if(before!==snapshot())throw Error('Inputs changed during save.');
 await display(data);
 if(before!==snapshot())throw Error('Inputs changed during save.');
 for(const input of [...durationInputs,alignRF])input.classList.remove('pending-write');
 stageID=null;
 stagedSnapshot=null;
 message('Parameters calculated and saved to settings.json.');
}
async function showAcquisitionRead(data){
 const {ip,port,timestamp}=data.acquisitionRead;
 const selected=target();
 if(ip!==selected.ip||port!==selected.port)return;
 const durations=durationsFromTicks(data.ticks);
 // Only acquisition overrides change. Preserve unrelated edits and defaults.
 for(const name of ['FT1eje2DT','FT2eje2DT2','FT1eje2MTinj','FT2eje2MTinj','FT1eje2MTeje','FT2eje2MTeje']){
  const input=$(name);
  if(!Number.isFinite(durations[name]))continue;
  input.value=durations[name];
  input.classList.remove('pending-write','unrecovered');
 }
 invalidate();
 readTimings=readTimingValues(data.ticks,data);
 $('readStatus').textContent='Acquisition timing verified at '+ip+' at '+readTime(timestamp);
 $('readError').hidden=true;
 await display(data);
 message('Acquisition timing registers verified. Output routing and polarity were not read.');
}
async function load(remember=false,remote){
 if(remote?.acquisitionRead)return showAcquisitionRead(remote);
 const data=remote??await request(remember ? 'parameters?restore=1' : 'parameters');
 const edited=new Set(remote?[...durationInputs,alignRF].filter(input=>input.classList.contains('pending-write')):[]);
 const {Ma,rfoff2eje,FTrfclk,alignRF:alignmentEnabled,swapLptRoles,...physical}=data.parameters;
 lptRoles[0].value=swapLptRoles ? 'reference' : 'analyte';
 lptRoles[1].value=swapLptRoles ? 'analyte' : 'reference';
 const rest=swapLptRoles ? swapLptDurations(physical) : physical;
 if(!edited.has(alignRF))alignRF.checked=alignmentEnabled!==false;
 if(remember)rest.rf2acc=data.localRfWait??rest.rf2acc;
 legacyMa=Ma;
 const delay=rfoff2eje/FTrfclk;
 const defaults=data.timingDefaults??{};
 for(const input of [...durationInputs,alignRF])if(!edited.has(input))input.classList.remove('pending-write');
 for(const [name,value] of Object.entries({vetoR:'',vetoT:'',...rest,FTrfclk,shuntingDelay:Number(delay.toPrecision(12))})){
  const input=$(name);
  if(edited.has(input))continue;
  input.value=value;
  input.classList.remove('unrecovered');
 }
 for(const input of durationInputs){
  if(!edited.has(input)&&Object.hasOwn(defaults,input.name))input.value=defaults[input.name]??'';
 }
 if(!edited.has(alignRF)&&Object.hasOwn(defaults,'alignRF'))alignRF.checked=defaults.alignRF;
 savedRfWait=edited.has(rfWait)?(defaults.rf2acc??rest.rf2acc):numericValue(rfWait);
 loadedShunting={delay:Number(delay.toPrecision(12)),frequency:FTrfclk,cycles:rfoff2eje};
 updateShuntingCycles();
 invalidate();
 const before=snapshot();
 const restored=remember ? await restoreReadback(data) : null;
 let previewError;
 if(restored){
  current=data;
 }else{
  let displayed=data;
  try{
   if(Object.keys(defaults).length||alignmentEnabled===undefined){
    displayed=await request('timing-preview',{parameters:parameters()});
   }
  }catch(error){
   if(!Object.keys(defaults).length)throw error;
   previewError=error.message;
  }
  await display(displayed);
 }
 if(before!==snapshot())throw Error('Inputs changed while loading server parameters');
 if(restored){
  applyReadbackDurations(restored,defaults);
  message('Last FPGA readback restored. Use Test Timing before writing.');
 }else if(previewError){
  message('Saved Timing Controls loaded. Preview could not be updated: '+previewError,{error:true});
 }else{
  const source=data.restoredSent&&!Object.keys(defaults).length ? 'Last sent parameters restored.' : 'Server parameters loaded.';
  message(source+' Use Test Timing before writing.');
 }
}
function hasUnsavedRfWait(){
 return numericValue(rfWait)!==savedRfWait;
}
function requireSavedRfWait(){
 if(hasUnsavedRfWait())throw Error('Press Enter in FT RF Settle Time to save the edit first.');
}
alignRF.addEventListener('input',()=>alignRF.classList.add('pending-write'));
for(const input of [...durationInputs.filter(input=>!input.disabled),alignRF]){
 if(input!==alignRF)input.addEventListener('change',()=>roundDurationEdit(input));
 input.addEventListener('keydown',event=>{
  if(event.key!=='Enter'||event.isComposing)return;
  event.preventDefault();
  if(event.repeat)return;
  if(busy){
   message('Another timing operation is running. Press Enter to retry.',{error:true});
   return;
  }
  if(input!==alignRF)roundDurationEdit(input);
  void action(async()=>{
   const readValue=()=>input===alignRF ? input.checked : numericValue(input);
   const value=readValue();
   if(typeof value!=='boolean'&&!Number.isFinite(value)&&!(value===null&&['vetoR','vetoT'].includes(input.name))){
    throw Error('Enter a finite timing value.');
   }
   await request('timing-default',{name:input.name,value});
   if(input===rfWait)savedRfWait=value;
   if(Object.is(readValue(),value)){
    input.classList.remove('pending-write');
    message('Timing value saved to settings.json. Use Test Timing before writing.');
   }else{
    message('Earlier timing value saved. Press Enter to save the current edit.');
   }
  });
 });
}
$('durations').addEventListener('submit',e=>e.preventDefault());
$('durations').addEventListener('input',()=>{
 updateShuntingCycles();
 invalidate();
 message(hasUnsavedRfWait() ? 'Press Enter in FT RF Settle Time to save the edit.' : 'Parameters changed. Use Test Timing before writing.');
});
for(const name of ['ip','port'])$(name).addEventListener('input',()=>{stageID=null;stagedSnapshot=null;gate();});
for(const [index,select] of lptRoles.entries()){
 select.addEventListener('change',()=>{
  lptRoles[1-index].value=select.value==='analyte' ? 'reference' : 'analyte';
  invalidate();
  if(current&&!busy&&!hasUnsavedRfWait())$('testTiming').click();
  else message('LPT roles changed. Use Test Timing before writing.');
 });
}
$('testTiming').onclick=()=>action(async()=>{
 invalidate();
 if(!current)throw Error('Click Load File before testing timing.');
 const input=parameters();
 validateTimingInputs(input);
 requireSavedRfWait();
 const revision=durationRevision;
 const data=await request('calculate',{parameters:input});
 if(revision!==durationRevision)throw Error('Parameters changed. Run Test Timing again.');
 await display(data);
 if(revision!==durationRevision)throw Error('Parameters changed. Run Test Timing again.');
 writeReady=true;
 $('readError').hidden=true;
 $('readError').textContent='';
 message('Timing validated on the Node.js server. Ready to write to FPGA.');
});
$('readServer').onclick=()=>action(load);
$('saveToFile').onclick=()=>action(saveToFile);
$('writeFPGAButton').onclick=()=>action(async()=>{
 const values=parameters();
 if(!writeReady||Object.keys(values).some(name=>values[name]!==current.parameters[name]))throw Error('Run Test Timing before writing.');
 if(!confirm('Write the 64 base timing values to this device? Existing output routing/polarity is preserved. This does not activate.'))return;
 stageID=null;stagedSnapshot=null;
 const before=snapshot(),revision=durationRevision,selected=target();
 const submitted=editableInputs.map(input=>[input,input.value]);
 message('Writing timings to FPGA and verifying readback…');
 const result=await request('stage',{...selected,ticks:current.ticks,parameters:current.parameters,ack:true,verifyReadback:true});
 if(selected.ip===target().ip&&selected.port===target().port){
  for(const [input,value] of submitted){
   if(input.value===value)input.classList.remove('pending-write');
  }
 }
 const inputsMatch=revision===durationRevision&&before===snapshot();
 if(inputsMatch)stagedSnapshot=before;
 if(!result.verified){
  message(`${result.message} Verification failed: ${result.verificationError||'No matching readback.'} Activate remains disabled.`,{error:true});
 }else if(!inputsMatch){
  message(`${result.message} Inputs changed during the write. Write the current timings before activating.`,{error:true});
 }else{
  stageID=result.id;
  message(`${result.message} FPGA readback matches. Activate (Z00) is ready.`);
 }
});
function applyReadbackDurations(reconstructed,defaults={}){
 if(lptRoles[0].value==='reference')reconstructed=swapLptDurations(reconstructed);
 for(const input of durationInputs){
  if(input.name==='rf2acc'||input.name==='FTrfclk'||Object.hasOwn(defaults,input.name)){
   input.classList.remove('unrecovered');
   continue;
  }
  const recovered=Number.isFinite(reconstructed[input.name]);
  if(recovered)input.value=reconstructed[input.name];
  input.classList.toggle('unrecovered',!recovered);
  if(recovered&&input.name==='shuntingDelay')loadedShunting=null;
 }
 updateShuntingCycles();
 invalidate();
 const ftCoolingNote='FTejeLead' in reconstructed
  ? ' FT Ejection Lead was measured from the end of Cool in both FT cycles.'
  : ' FT Ejection Lead requires matching measurements from both FT cycles.';
 console.log(`${Object.keys(reconstructed).length} parameters reconstructed from FPGA memory.${ftCoolingNote} Fields with dashed borders retain previous values.`);
}
// The manual read also displays and decodes routing, polarity, and timing registers.
$('readFPGAButton').onclick=()=>action(async()=>{
 stageID=null;const before=snapshot(),selected=target(),started=Date.now();
 const label=`${selected.ip||'(no IP)'}:${selected.port}`;
 $('readError').hidden=true;$('readError').textContent='';
 message(`Reading FPGA at ${label}…`);$('readFPGAButton').textContent='Reading…';
 try{
  const result=await request('read',{...selected,explicitRead:true});
  if(!current)throw Error('Server parameters have not loaded. Click Load File and try Read FPGA again.');
  const readback={...selected,mode:session.mode,timestamp:Date.now(),words:result.words};
  await showReadback(readback,current);
  let remembered=true;
  try{localStorage.setItem(readbackStorageKey,JSON.stringify(readback));}catch{remembered=false;}
  const verifyingWrite=stagedSnapshot!==null;
  const verifiedCandidate=result.verified&&before===snapshot()&&before===stagedSnapshot;
  applyReadbackDurations(result.durations);
  $('log').textContent=JSON.stringify(result,null,2);
  // A matching upload remains verified; reconstruction alone does not change device memory.
  stageID=verifiedCandidate?result.id:null;stagedSnapshot=verifiedCandidate?snapshot():null;
  const zero=Object.values(result.words).every(v=>v===0);
  const text=`Read complete from ${label} (${session.mode}) in ${((Date.now()-started)/1000).toFixed(1)} s: ${Object.keys(result.words).length} words received.${zero?' All returned words are zero.':''}${verifiedCandidate?' Staged timings verified. Activate (Z00) is ready.':verifyingWrite?' Verification failed or inputs changed. Write to FPGA and read again before activating.':''}`;
  message(remembered?text:`${text} Browser storage is unavailable or full. This read could not be saved for reload.`,{error:verifyingWrite&&!verifiedCandidate});
 }catch(error){
  const diagnostic={time:new Date().toISOString(),mode:session.mode,target:selected,elapsedSeconds:(Date.now()-started)/1000,...error.diagnostic,error:error.message};
  $('readError').textContent=JSON.stringify(diagnostic,null,2);$('readError').hidden=false;
  $('log').textContent=JSON.stringify(diagnostic,null,2);message(`Read failed: ${error.message}`,{error:true});
 }finally{$('readFPGAButton').textContent='Read FPGA';}
});
$('activate').onclick=()=>action(async()=>{if(stagedSnapshot!==snapshot())throw Error('Parameters or target changed. Write to FPGA again.');if(prompt('Z00 applies staged memory. Type ACTIVATE to proceed.')!=='ACTIVATE')return;const id=stageID;stageID=null;stagedSnapshot=null;const result=await request('activate',{...target(),id,confirm:'ACTIVATE'});message(result.message);});
let queuedTiming,queuedReadback;
function applyQueuedTiming(){
 if(busy)return;
 if(queuedTiming){
  const data=queuedTiming;
  queuedTiming=null;
  void action(()=>load(false,data));
 }else if(queuedReadback){
  const data=queuedReadback;
  queuedReadback=null;
  const selected=target();
  if(current&&data.ip===selected.ip&&data.port===selected.port)void action(()=>showReadback(data,current));
 }
}

export function receiveControlUpdate({key,value,origin}){
 if(key==='scan'){showScan(value);return;}
 if(origin===controlClient){
  if(key==='preferences')applyAfgLimits(value);
  if(key==='timing')queuedTiming=null;
  if(key==='fpga-readback'||key==='fpga-stage')queuedReadback=null;
  return;
 }
 if(key==='timing'){
  queuedTiming=value;
  applyQueuedTiming();
 }else if(key==='afg'){
  showAfgReadings(value);
 }else if(key==='preferences'){
  const before=target();
  showDevicePreferences(value);
  if(JSON.stringify(before)!==JSON.stringify(target())){stageID=null;stagedSnapshot=null;gate();}
 }else if(key==='mount'){
  mountInput.value=value;
 }else if(key==='fpga-stage'){
  queuedReadback=null;
  stageID=null;
  stagedSnapshot=null;
  gate();
 }else if(key==='fpga-readback'){
  queuedReadback=value;
  applyQueuedTiming();
 }
 window.dispatchEvent(new CustomEvent('mrtof-control-update',{detail:{key,value}}));
}
await action(()=>load(true));
