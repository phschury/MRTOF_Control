import {createConnection, isIPv4} from 'node:net';

export const afgTraps = ['reference', 'flat', 'analyte'];
export const afgModel = 'GW Instek AFG-30xx';
export const limitFields = afgTraps.map(trap => trap + 'AfgMaxVpp');

export function validLimit(value) {
  return typeof value === 'string' && (value.trim() === '' ||
    (/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()) &&
     Number.isFinite(Number(value)) && Number(value) > 0));
}

// Only compare a peak-to-peak value with the saved limit for this trap.
export function allowedAmplitude(preferences, trap, vpp) {
  const limit = preferences?.[trap + 'AfgMaxVpp'];
  return afgTraps.includes(trap) && validLimit(limit) && Number.isFinite(vpp) &&
    vpp >= 0 && Number(limit) > 0 && vpp <= Number(limit);
}

function numeric(raw) {
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:E[+-]?\d+)?$/i.test(raw) || !Number.isFinite(Number(raw)))
    throw Error('Invalid AFG numeric response');
  return Number(raw);
}

function parseState(value, name) {
  if (value === '1' || value === 'ON') return true;
  if (value === '0' || value === 'OFF') return false;
  throw Error('Invalid AFG ' + name + ' status');
}

// GW Instek AFG-3021/3022/3031/3032 manual pp. 294, 302–303, 363–365.
// APPL? reports the current waveform and parameters together.
export async function readInstek(query, channel = 1) {
  if (channel !== 1 && channel !== 2) throw Error('Invalid AFG channel');
  const source = 'SOUR' + channel + ':';
  const amplitudeUnit = await query(source + 'VOLT:UNIT?');
  if (!['VPP','VRMS','DBM'].includes(amplitudeUnit)) throw Error('Unknown AFG amplitude unit');
  const raw = (await query(source + 'APPL?')).replace(/^"(.*)"$/, '$1');
  const [waveform, frequency, level] = raw.split(/\s*,\s*|\s+/);
  if (!/^[A-Z][A-Z0-9]*$/.test(waveform)) throw Error('Invalid AFG waveform');
  const frequencyHz = /^(DC|NOIS|NOISE)$/.test(waveform) ? null : numeric(frequency);
  const amplitude = waveform === 'DC' ? null : numeric(level);
  if (frequencyHz < 0 || (amplitudeUnit !== 'DBM' && amplitude < 0)) throw Error('Invalid AFG settings');
  const burst = parseState(await query(source + 'BURS:STAT?'), 'burst');
  const phaseDeg = burst && !waveform.startsWith('PULS') ? numeric(await query(source + 'BURS:PHAS?')) : null;
  const outputActive = parseState(await query('OUTP' + channel + '?'), 'output');
  return {waveform, frequencyHz, amplitude, amplitudeUnit, burst, phaseDeg, outputActive};
}

export function readAfg(target, connect = createConnection) {
  return withInstek(target, connect, readInstek);
}

export async function writeAfgPhase(target, phaseDeg, connect = createConnection) {
  if (!Number.isFinite(phaseDeg) || Math.abs(phaseDeg) > 360) throw Error('Phase must be between −360° and 360°.');
  return withInstek(target, connect, async (query, channel, send) => {
    const data = await readInstek(query, channel);
    if (!data.burst || data.phaseDeg === null) throw Error('Burst phase unavailable. Check burst mode and waveform.');
    const command = 'SOUR' + channel + ':BURS:PHAS';
    send(command + ' ' + phaseDeg);
    const readback = numeric(await query(command + '?'));
    if (readback !== phaseDeg) throw Error('Requested ' + phaseDeg + '°, read back ' + readback + '°.');
    return {...data, phaseDeg:readback};
  });
}

async function withInstek({ip, model, channel = 1}, connect, operation) {
  if (model !== afgModel || !isIPv4(ip)) throw Error('Select an AFG model and enter a valid IPv4 address.');
  const socket = connect({host:ip, port:1026});
  const timer = setTimeout(() => socket.destroy(Error('AFG communication timed out')), 5000);
  try {
    socket.setEncoding('ascii');
    const chunks = socket[Symbol.asyncIterator]();
    const send = command => socket.write(command + '\n');
    return await operation(async command => {
      send(command);
      let line = '';
      while (!line.includes('\n')) {
        const {value,done} = await chunks.next();
        if (done) throw Error('AFG closed connection before replying');
        line += value;
        if (line.length > 1024) throw Error('AFG response too long');
      }
      return line.trim().toUpperCase();
    }, channel, send);
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

// Use channel-specific setters to preserve burst mode and the other waveform settings.
export async function writeScanAfg(target,kind,value,connect=createConnection) {
 if(kind==='phase')return writeAfgPhase(target,value,connect);
 if(!Number.isFinite(value)||value<=0||!['frequency','amplitude'].includes(kind))throw Error('Invalid RF setpoint.');
 return withInstek(target,connect,async(query,channel,send)=>{
  const before=await readInstek(query,channel);
  if(!/^SIN(E|USOID(AL)?)?$/.test(before.waveform)||before.amplitudeUnit!=='VPP'||!before.outputActive)
   throw Error('RF scan requires an active sine output in Vpp.');
  const frequency=kind==='frequency';
  const command='SOUR'+channel+(frequency?':FREQ':':AMPL');
  const requested=frequency?Number((value*1e6).toPrecision(15)):value;
  send(command+' '+requested);
  const actual=numeric(await query(command+'?'));
  if(Math.abs(actual-requested)>Math.max(1,requested)*1e-10)throw Error('RF readback differs from the requested '+kind+'.');
  return {...before,[frequency?'frequencyHz':'amplitude']:actual};
 });
}
