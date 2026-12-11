import net from 'node:net';
import {win32} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {config} from './protocol.js';
import {mcsStartUnitNs} from './public/acquisition-numbers.js';
import {mcsHeaderCommands} from './public/acquisition.js';

export const MCS_PORT = 6342;
const SEGMENT_BINS = 1000;
const MAX_DISPLAY_BINS = 1_000_000;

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
 const firstChannel = Math.floor(offsetUs * 1000 / mcsStartUnitNs);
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
 return filename.replace(/\.(?:mpa|lst)$/i, '') + '.png';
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

export async function startMcsAcquisition(target, setup, {connect = net.createConnection, beforeStart} = {}) {
 const {readSettings, isRunning, command, waitForRunning, stopIfRunning} = mcsControl(target, connect);
 await stopIfRunning(() => setup.listPath);
 const previous = await readSettings();
 if (previous.length < 476) throw Error('MCS settings reply lacks the data-file settings.');
 const presets = (previous.readUInt32LE(84) | 4) >>> 0;
 for (const value of [
  `range=${setup.bins}`, `bitshift=${setup.shift.toString(16)}`, `fstchan=${setup.firstChannel}`,
  `swpreset=${setup.sweeps}`, `prena=${presets.toString(16)}`, `mpaname=${setup.mpaPath}`,
  'savedata=3', 'autoinc=0', ...setup.commentCommands,
 ]) await command(value);

 const configured = await readSettings();
 const actual = decodeMcsSettings(configured);
 const filename = readMcsFilename(configured);
 // The MCS can round the requested range up to a multiple of 128 bins.
 const roundedBins = Math.ceil(setup.bins / 128) * 128;
 if (configured.length < 476 || (actual.numberOfBins !== setup.bins && actual.numberOfBins !== roundedBins) ||
     Math.abs(actual.binWidthNs - setup.binWidthNs) > 1e-9 ||
     Math.abs(actual.acquisitionDelayNs - setup.firstChannel * mcsStartUnitNs) > Math.max(mcsStartUnitNs, actual.binWidthNs) ||
     configured.readDoubleLE(168) !== setup.sweeps || !(configured.readUInt32LE(84) & 4) ||
     (configured.readUInt32LE(192) & 7) !== 3 || configured.readUInt32LE(196) !== 0 ||
     win32.normalize(filename).toLowerCase() !== setup.mpaPath.toLowerCase()) {
  throw Error('MCS readback does not match the requested acquisition settings.');
 }
 if (await isRunning()) throw Error('The MCS began acquiring before Start was sent.');
 await beforeStart?.();
 try {
  await command('start');
  if (!await waitForRunning(true)) throw Error('The MCS did not report an active acquisition.');
 } catch (error) {
  throw Error('Could not confirm the MCS start. Check the MCS before trying again. ' + error.message);
 }
}

// Match pi-steerer/NodeJS/server.mjs (readMcsSettings/serveMcsSpectrum):
// :T:0: returns the shared settings for both TAG spectra.
export function decodeMcsSettings(payload, first = 0) {
 if (payload.length < 184) throw Error('Incomplete MCS acquisition settings: ' + payload.length + ' bytes');
 const numberOfBins = payload.readInt32LE(0);
 if (numberOfBins < 1) throw Error('Invalid MCS spectrum length: ' + numberOfBins);
 const shift = payload.readUInt32LE(40) & 0xff;
 const binWidthNs = 0.1 * 2 ** shift;
 // BOARDSETTING.fstchan is stored at one quarter of the acquisition
 // delay in bin units (legacy MCS_Client.cpp). The Steerer plot used
 // a further factor of 1/2, which halves our absolute TOF offset.
 const fstchan = payload.readDoubleLE(176);
 const acquisitionDelayNs = 4 * fstchan * binWidthNs;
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
export async function readMcsSpectrum(target, channel = 0, {connect = net.createConnection} = {}) {
 target = config(target);
 if (channel !== 0 && channel !== 1) throw Error('Select MCS spectrum 0 or 1');
 const settings = decodeMcsSettings(await readBlock(target, ':T:0:', 16 * 1024, connect));
 const limit = settings.numberOfBins;
 const numberOfBins = limit - 1;
 if (numberOfBins > MAX_DISPLAY_BINS) throw Error(`MCS has ${limit} bins; the display supports at most ${MAX_DISPLAY_BINS} readable bins`);
 const startStatus = await readRuntime(target, connect);
 const counts = new Array(numberOfBins).fill(null);
 const failedSegments = [];
 let receivedBins = 0;
 for (let first = 0; first < numberOfBins; first += SEGMENT_BINS) {
  const width = Math.min(SEGMENT_BINS, numberOfBins - first);
  const bytes = width * 4;
  const command = `:D:0:${channel}:${first}:${width}`;
  try {
   const payload = await readBlock(target, command, bytes + 4, connect);
   if (payload.length !== bytes && payload.length !== bytes + 4) {
    throw Error(`requested ${bytes} or ${bytes + 4} bytes, received ${payload.length} bytes`);
   }
   const offset = payload.length - bytes;
   for (let i = 0; i < width; i++) counts[first + i] = payload.readUInt32LE(offset + 4 * i);
   receivedBins += width;
  } catch (error) {
   // Do not interpret an ambiguous short reply as valid counts. Keep these
   // bin positions as null, and continue reading subsequent segments.
   failedSegments.push({firstBin: first, lastBinExclusive: first + width, error: error.message});
  }
 }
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
  firstBinTimeNs: settings.firstBinTimeNs, counts,
  receivedBins, failedSegments, runtimeAtStartMs, runtimeMs, runtimeError, acquisition,
  readAt: new Date().toISOString()};
}
