import net from 'node:net';
import {win32} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {config} from './protocol.js';
import {mcsDelayStepNs,mcsFirstChannel} from './public/acquisition-numbers.js';
import {mcsHeaderCommands} from './public/acquisition.js';

export const MCS_PORT = 6342;
const SEGMENT_BINS = 1000;
const HISTOGRAM_BIN_TOLERANCE = 100;
const MAX_DISPLAY_BINS = 1_000_000;
// DATSETTING bit 1 writes the list file. Bit 0 would also auto-save spectra on Halt.
const LIST_FILE_SAVE_MODE = 2;

// Legacy MCS_Client.cpp sends a 4097-byte ASCII command buffer, followed
// by a response consisting of a BE byte count and a command-specific payload.
function readBlock(target, command, maxBytes, connect, {allowEmpty = false} = {}) {
 return new Promise((resolve, reject) => {
  const socket = connect({host: target.ip, port: target.port});
  const header = Buffer.alloc(4);
  let headerBytes = 0, payload, received = 0, done = false;
  const deadline = setTimeout(() => finish(Error('MCS response timed out')), 3000);
  function finish(error) {
   if (done) return;
   done = true;
   clearTimeout(deadline);
   socket.destroy();
   if (error) reject(error);
   else resolve(payload);
  }
  socket.on('connect', () => {
   const request = Buffer.alloc(4097);
   request.write(command, 'ascii');
   socket.write(request);
  });
  socket.on('error', finish);
  socket.on('end', () => finish(Error('MCS closed the connection before the complete response arrived')));
  socket.on('close', () => finish(Error('MCS connection closed before the complete response arrived')));
  socket.on('data', chunk => {
   if (done) return;
   if (headerBytes < 4) {
    const count = Math.min(4 - headerBytes, chunk.length);
    chunk.copy(header, headerBytes, 0, count);
    headerBytes += count;
    chunk = chunk.subarray(count);
    if (headerBytes < 4) return;
    const length = header.readUInt32BE();
    if ((!length && !allowEmpty) || length > maxBytes) return finish(Error('Invalid MCS response length: ' + length));
    payload = Buffer.alloc(length);
   }
   if (chunk.length > payload.length - received) return finish(Error('Unexpected extra MCS response bytes'));
   chunk.copy(payload, received);
   received += chunk.length;
   if (received === payload.length) finish();
  });
 });
}

function mcsOutputPath({folder, filename}) {
 if (typeof folder !== 'string' || !/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+\\?)/i.test(folder) ||
     /[^ -~]|[<>";|?*/]/.test(folder) || folder.slice(2).includes(':')) {
  throw Error('Enter an absolute Windows output folder.');
 }
 if (typeof filename !== 'string' || !filename.trim() || /[^ -~]|[<>":;|?*/\\]/.test(filename) ||
     /[. ]$/.test(filename) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(filename)) {
  throw Error('Choose a nickname that produces a valid Windows filename.');
 }
 const mpaPath = win32.join(folder, filename + '.mpa');
 if (mpaPath.length > 255) throw Error('The MCS output path must fit in 255 characters.');
 return mpaPath;
}

export function prepareMcsAcquisition(input = {}, timing) {
 const {sweeps, bins, binWidthNs, offsetUs, memo} = input;
 const mpaPath = mcsOutputPath(input);
 const shift = Math.round(Math.log2(binWidthNs / 0.1));
 if (!Number.isFinite(binWidthNs) || !Number.isInteger(shift) || shift < 0 || shift > 10 ||
     Math.abs(binWidthNs - 0.1 * 2 ** shift) > 1e-9) throw Error('Select a supported MCS bin width.');
 if (!Number.isSafeInteger(bins) || bins < 1 || bins > MAX_DISPLAY_BINS ||
     !Number.isSafeInteger(sweeps) || sweeps < 1) throw Error('Enter valid positive histogram and sweep counts.');
 const firstChannel = mcsFirstChannel(offsetUs);
 if (!Number.isFinite(offsetUs) || !Number.isSafeInteger(firstChannel) ||
     firstChannel < 0 || firstChannel > 0x7fffffff) throw Error('Invalid MCS acquisition delay.');
 const header=timing?{...input.header,tag0Eject:timing.FT1eje2MTeje,
  tag1Eject:timing.FT2eje2MTeje,cycleUs:timing.M_Period}:input.header;
 const commentCommands=mcsHeaderCommands(mpaPath.slice(0,-4),header,memo);
 return {mpaPath, listPath: mpaPath.slice(0, -4) + '.lst', bins, sweeps, binWidthNs, shift, firstChannel, commentCommands};
}

function readMcsFilename(payload) {
 if (!payload || payload.length < 476) return '';
 return payload.toString('latin1', 220, 476).split('\0', 1)[0];
}

function screenshotPath(filename) {
 // :W: invokes a Windows program. Pass only characters safe inside its quoted path argument.
 if (!filename || /[^a-z0-9_ .@+\\:-]/i.test(filename) ||
     /[\\. ]$/.test(filename) || filename.replace(/^[a-z]:/i, '').includes(':')) return '';
 return filename.replace(/\.(?:mpa|lst)$/i, '') + '-mpant.png';
}

function mcsControl(target, connect) {
 target = config(target);
 const readSettings = () => readBlock(target, ':T:0:', 16 * 1024, connect);
 const isRunning = async () => (await readAcquisitionStatus(target, connect)).running;
 async function command(value) {
  const response = await readBlock(target, value, 4096, connect, {allowEmpty: true});
  const message = response.toString('ascii').replace(/\0+$/, '').trim();
  if (/\b(?:error|failed|invalid|unknown command)\b/i.test(message)) {
   throw Error(`MCS rejected ${value.split('=')[0]}: ${message}`);
  }
 }
 async function waitForRunning(expected, limit = 5) {
  for (let check = 0; check < limit; check++) {
   if (await isRunning() === expected) return true;
   if (check + 1 < limit) await delay(150);
  }
  return false;
 }
 async function stopIfRunning(fallbackPath) {
  if (!await isRunning()) return {stopped:false};
  const activeSettings = await readSettings().catch(() => null);
  const pngPath = screenshotPath(readMcsFilename(activeSettings)) || screenshotPath(fallbackPath());
  if (!pngPath) throw Error('The active acquisition screenshot needs a compatible output filename.');
  try {
   await command(`:W:  ./screenshot.exe -wt "MPANT - MCS6A"  -o "${pngPath}"  `);
  } catch (error) {
   throw Error('Could not save the active acquisition screenshot. ' + error.message);
  }
  try {
   await command('halt');
   // The controller can report 0x03 while halting and writing the list file.
   if (!await waitForRunning(false, 40)) throw Error('The MCS still reports an active acquisition.');
  } catch (error) {
   throw Error('Could not confirm the MCS halt. ' + error.message);
  }
  return {stopped:true, screenshotPath:pngPath};
 }
 return {readSettings, isRunning, command, waitForRunning, stopIfRunning};
}

export function stopMcsAcquisition(target, fallback, {connect = net.createConnection} = {}) {
 const {stopIfRunning} = mcsControl(target, connect);
 return stopIfRunning(() => mcsOutputPath(fallback ?? {}));
}

export async function startMcsAcquisition(target, setup, {connect = net.createConnection, afterStop, beforeStart} = {}) {
 const {readSettings, isRunning, command, waitForRunning, stopIfRunning} = mcsControl(target, connect);
 await stopIfRunning(() => setup.listPath);
 await afterStop?.();
 const previous = await readSettings();
 if (previous.length < 476) throw Error('MCS settings reply lacks the data-file settings.');
 const presets = (previous.readUInt32LE(84) | 4) >>> 0;
 // Set the bin width before entering the range in bins at that width.
 for (const value of [
  `bitshift=${setup.shift.toString(16)}`, `range=${setup.bins}`, `fstchan=${setup.firstChannel}`,
  `swpreset=${setup.sweeps}`, `prena=${presets.toString(16)}`, `mpaname=${setup.mpaPath}`,
  `savedata=${LIST_FILE_SAVE_MODE}`, 'autoinc=0', ...setup.commentCommands,
 ]) await command(value);

 if (await isRunning()) throw Error('The MCS began acquiring before Start was sent.');
 await beforeStart?.();
 try {
  await command('start');
  if (!await waitForRunning(true)) throw Error('The MCS did not report an active acquisition.');
 } catch (error) {
  throw Error('Could not confirm the MCS start. Check the MCS before trying again. ' + error.message);
 }

 try {
  verifyMcsAcquisition(await readSettings(), setup);
 } catch (error) {
  // Start was confirmed. A failed or mismatched readback is diagnostic only.
  return {readbackWarning:error.message};
 }
}

function verifyMcsAcquisition(configured, setup) {
 if (configured.length < 476) {
  throw Error(`Incomplete MCS readback. Expected at least 476 bytes, received ${configured.length}.`);
 }
 const actual = readMcsSpectrumSettings(configured);
 const filename = readMcsFilename(configured);
 const binsPerTag = actual.binsPerTag ?? actual.numberOfBins / 2;
 const requestedDelayNs = setup.firstChannel * mcsDelayStepNs;
 const delayToleranceNs = Math.max(mcsDelayStepNs, actual.binWidthNs);
 const sweeps = configured.readDoubleLE(168);
 const sweepPresetEnabled = Boolean(configured.readUInt32LE(84) & 4);
 const saveMode = configured.readUInt32LE(192) & 7;
 const autoIncrement = configured.readUInt32LE(196);
 const mismatches = [];
 function compare(matches, label, requested, received) {
  if (!matches) mismatches.push(`${label} (requested ${requested}, read back ${received})`);
 }
 compare(Number.isSafeInteger(binsPerTag) && Math.abs(binsPerTag - setup.bins) <= HISTOGRAM_BIN_TOLERANCE,
  'Histogram bins per TAG', setup.bins, binsPerTag);
 compare(Math.abs(actual.binWidthNs - setup.binWidthNs) <= 1e-9,
  'Bin width', `${setup.binWidthNs} ns`, `${actual.binWidthNs} ns`);
 compare(Math.abs(actual.acquisitionDelayNs - requestedDelayNs) <= delayToleranceNs,
  'Acquisition delay', `${Number(requestedDelayNs.toPrecision(12))} ns`,
  `${Number(actual.acquisitionDelayNs.toPrecision(12))} ns`);
 compare(sweeps === setup.sweeps, 'Sweep count', setup.sweeps, sweeps);
 compare(sweepPresetEnabled, 'Sweep preset', 'enabled', 'disabled');
 compare(saveMode === LIST_FILE_SAVE_MODE, 'Save mode', LIST_FILE_SAVE_MODE, saveMode);
 compare(autoIncrement === 0, 'Auto-increment', 0, autoIncrement);
 compare(win32.normalize(filename).toLowerCase() === setup.mpaPath.toLowerCase(),
  'Output filename', `"${setup.mpaPath}"`, filename ? `"${filename}"` : '(empty)');
 if (mismatches.length) {
  throw Error('MCS readback does not match the requested acquisition settings.\n' + mismatches.join('\n'));
 }
}

// Match pi-steerer/NodeJS/server.mjs (readMcsSettings/serveMcsSpectrum).
// :T:0: returns the shared settings for both TAG spectra.
function readMcsSpectrumSettings(payload) {
 const displayLength = payload.readInt32LE(0);
 const xBins = payload.readInt32LE(36);
 // Tagged maps report the combined display length and a separate per-row x dimension.
 const binsPerTag = xBins > 0 && displayLength % xBins === 0 ? xBins : null;
 const numberOfBins = binsPerTag ?? displayLength;
 const shift = payload.readUInt32LE(40) & 0xff;
 const binWidthNs = 0.1 * 2 ** shift;
 // The MCS delay step is independent of histogram bitshift.
 const fstchan = payload.readDoubleLE(176);
 const acquisitionDelayNs = fstchan * mcsDelayStepNs;
 return {numberOfBins, binsPerTag, shift, binWidthNs, fstchan, acquisitionDelayNs};
}

export function decodeMcsSettings(payload, first = 0) {
 if (payload.length < 184) throw Error('Incomplete MCS acquisition settings: ' + payload.length + ' bytes');
 const {numberOfBins, shift, binWidthNs, fstchan, acquisitionDelayNs} = readMcsSpectrumSettings(payload);
 if (numberOfBins < 1) throw Error('Invalid MCS spectrum length: ' + numberOfBins);
 const firstBinTimeNs = acquisitionDelayNs + first * binWidthNs;
 // A signed start offset is valid; do not reject it simply for being negative.
 if (!Number.isFinite(firstBinTimeNs) ||
     !Number.isFinite(firstBinTimeNs + numberOfBins * binWidthNs)) {
  throw Error('Invalid MCS time-of-flight settings (bitshift ' + shift + ')');
 }
 return {numberOfBins, binWidthNs, fstchan, acquisitionDelayNs, firstBinTimeNs};
}

// data_echo_mcs.c packs the 7887-compatible :2: reply in big-endian order.
// Its first word counts start events. The DLL's Status.started is at byte 44.
export function decodeMcsAcquisitionStatus(payload) {
 if (payload.length !== 56) throw Error('Unexpected MCS status length: ' + payload.length);
 const runtimeMs = payload.readDoubleBE(4) * 1000;
 if (!Number.isFinite(runtimeMs) || runtimeMs < 0) throw Error('Invalid MCS acquisition runtime');
 const started = payload.readDoubleBE(44);
 if (![0, 1, 3].includes(started)) throw Error('Unknown MCS acquisition state: ' + started);
 // A halt in progress (3) is still active until the hardware reports 0.
 return {runtimeMs,running:started !== 0};
}

async function readAcquisitionStatus(target, connect) {
 return decodeMcsAcquisitionStatus(await readBlock(target, ':2:0', 56, connect));
}

// Read only the packed status and native settings blocks, independently of the plot.
export async function readMcsState(target, {connect = net.createConnection} = {}) {
 target = config(target);
 const result = {ip:target.ip, port:target.port};
 try {
  const data = await readBlock(target, ':2:0', 56, connect);
  if (data.length !== 56) throw Error('Unexpected MCS status length: ' + data.length);
  result.status = {
   startEvents:data.readUInt32BE(0), runtimeSeconds:data.readDoubleBE(4),
   totalCounts:data.readDoubleBE(12), roiCounts:data.readDoubleBE(20),
   roiRate:data.readDoubleBE(28), sweeps:data.readDoubleBE(36),
   started:data.readDoubleBE(44), maxValue:data.readUInt32BE(52),
  };
 } catch (error) { result.statusError = error.message; }
 try {
  const data = await readBlock(target, ':T:0:', 16 * 1024, connect);
  if (data.length < 184) throw Error('Incomplete MCS settings: ' + data.length + ' bytes');
  const settings = readMcsSpectrumSettings(data);
  result.settings = {...settings, displayLength:data.readInt32LE(0), xBins:data.readInt32LE(36),
   presetFlags:data.readUInt32LE(84),
   sweepPreset:data.readDoubleLE(168)};
  if (data.length >= 476) {
   result.files = {saveFlags:data.readUInt32LE(192), autoIncrement:data.readUInt32LE(196),
    filename:readMcsFilename(data)};
  } else result.fileError = 'Incomplete file settings (' + data.length + ' bytes received).';
 } catch (error) { result.settingsError = error.message; }
 return {...result, readAt:new Date().toISOString()};
}

async function readRuntime(target, connect) {
 try {
  return {...await readAcquisitionStatus(target, connect),error:null};
 } catch(error) {
  // Status failure must not prevent the spectrum itself from being displayed.
  return {runtimeMs:null,error:error.message};
 }
}

// Query the acquisition limit, then stitch consecutive Steerer-style ROI
// reads. Deliberately exclude the final physical bin, which may trigger
// a boundary error on the MCS server.
export async function readMcsSpectrum(target, channel = 0, {connect = net.createConnection, includeBoth = false} = {}) {
 target = config(target);
 if (channel !== 0 && channel !== 1) throw Error('Select MCS spectrum 0 or 1');
 const settings = decodeMcsSettings(await readBlock(target, ':T:0:', 16 * 1024, connect));
 const limit = settings.numberOfBins;
 const numberOfBins = limit - 1;
 if (numberOfBins > MAX_DISPLAY_BINS) throw Error(`MCS has ${limit} bins; the display supports at most ${MAX_DISPLAY_BINS} readable bins`);
 const startStatus = await readRuntime(target, connect);
 const {counts,failedSegments,receivedBins} = await readTagBins(target,channel,numberOfBins,connect);
 const overlay = includeBoth ? await readTagBins(target,1-channel,numberOfBins,connect) : null;
 const endStatus = await readRuntime(target, connect);
 const acquisition = endStatus.error ? null : {running:endStatus.running,runtimeMs:endStatus.runtimeMs};
 const runtimeAtStartMs = startStatus.runtimeMs;
 const runtimeMs = endStatus.runtimeMs ?? runtimeAtStartMs;
 const runtimeResetDuringRead = runtimeAtStartMs !== null && endStatus.runtimeMs !== null && endStatus.runtimeMs < runtimeAtStartMs;
 const runtimeError = [startStatus.error,endStatus.error].filter(Boolean).join('; ') || null;
 if (runtimeResetDuringRead) {
  const error = Error('MCS acquisition restarted during the segmented spectrum read; discarded the mixed spectrum.');
  Object.assign(error,{runtimeAtStartMs,runtimeMs,runtimeResetDuringRead,acquisition});
  throw error;
 }
 if (numberOfBins && !receivedBins) {
  const firstFailure = failedSegments[0];
  const error = Error(`No valid TAG${channel} segments received (${failedSegments.length} failed; MCS limit ${limit}). First failure: bins ${firstFailure.firstBin}–${firstFailure.lastBinExclusive - 1}: ${firstFailure.error}`);
  Object.assign(error,{runtimeAtStartMs,runtimeMs,acquisition});
  throw error;
 }
 return {channel, firstBin: 0, lastBinExclusive: numberOfBins, limit, numberOfBins,
  binWidthNs: settings.binWidthNs, fstchan: settings.fstchan, acquisitionDelayNs: settings.acquisitionDelayNs,
  firstBinTimeNs: settings.firstBinTimeNs, counts, ...(overlay ? {overlay} : {}),
  receivedBins, failedSegments, runtimeAtStartMs, runtimeMs, runtimeError, acquisition,
  readAt: new Date().toISOString()};
}


async function readTagBins(target,channel,numberOfBins,connect,offsetBins=0,strict=false) {
 const counts = new Array(numberOfBins).fill(null);
 const failedSegments = [];
 let receivedBins = 0;
 for (let first = 0; first < numberOfBins; first += SEGMENT_BINS) {
  const width = Math.min(SEGMENT_BINS, numberOfBins - first);
  const bytes = width * 4;
  const command = `:D:0:${channel}:${first+offsetBins}:${width}`;
  try {
   const payload = await readBlock(target, command, bytes + 4, connect);
   if (payload.length !== bytes && payload.length !== bytes + 4) {
    throw Error(`requested ${bytes} or ${bytes + 4} bytes, received ${payload.length} bytes`);
   }
   const offset = payload.length - bytes;
   for (let i = 0; i < width; i++) counts[first + i] = payload.readUInt32LE(offset + 4 * i);
   receivedBins += width;
  } catch (error) {
   if(strict)throw error;
   // Do not interpret an ambiguous short reply as valid counts. Keep these
   // bin positions as null, and continue reading subsequent segments.
   failedSegments.push({firstBin: first, lastBinExclusive: first + width, error: error.message});
  }
 }
 return {channel,counts,failedSegments,receivedBins};
}

// Dedicated scan reads keep the shared monitor's baselines and viewport intact.
export async function readScanStatus(target, connect=net.createConnection) {
 const data=await readBlock(config(target),':2:0',56,connect);
 const status=decodeMcsAcquisitionStatus(data);
 const sweeps=data.readDoubleBE(36);
 if(!Number.isSafeInteger(sweeps)||sweeps<0)throw Error('Invalid MCS sweep count.');
 return {...status,running:data.readDoubleBE(44)===1,sweeps,time:new Date().toISOString()};
}

export async function readScanSettings(target, connect=net.createConnection) {
 const data=await readBlock(config(target),':T:0:',16*1024,connect);
 if(data.length<476)throw Error('Missing MCS file settings.');
 const filename=readMcsFilename(data);
 if(!filename)throw Error('Missing MCS filename.');
 return {...decodeMcsSettings(data),filename};
}

export async function readScanRoi(target,channel,roi,settings,connect=net.createConnection) {
 const {firstBinTimeNs,binWidthNs,numberOfBins}=settings;
 const first=Math.max(0,Math.ceil((roi[0]*1000-firstBinTimeNs)/binWidthNs-1e-8));
 const last=Math.min(numberOfBins-2,Math.floor((roi[1]*1000-firstBinTimeNs)/binWidthNs+1e-8));
 const n=last-first+1;
 if(n<1||n>100000)throw Error('Select an ROI containing 1–100,000 readable bins.');
 const result=await readTagBins(config(target),channel,n,connect,first,true);
 return {counts:result.counts,firstBinTimeNs:firstBinTimeNs+first*binWidthNs,binWidthNs};
}
