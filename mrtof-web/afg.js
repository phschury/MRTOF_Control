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

// GW Instek AFG-3021/3022/3031/3032 manual pp. 294, 303, 363–365.
// APPL? reports the current waveform and parameters together.
export async function readInstek(query) {
  const amplitudeUnit = await query('SOUR1:VOLT:UNIT?');
  if (!['VPP','VRMS','DBM'].includes(amplitudeUnit)) throw Error('Unknown AFG amplitude unit');
  const raw = (await query('SOUR1:APPL?')).replace(/^"(.*)"$/, '$1');
  const [waveform, frequency, level] = raw.split(/\s*,\s*|\s+/);
  if (!/^[A-Z][A-Z0-9]*$/.test(waveform)) throw Error('Invalid AFG waveform');
  const frequencyHz = /^(DC|NOIS|NOISE)$/.test(waveform) ? null : numeric(frequency);
  const amplitude = waveform === 'DC' ? null : numeric(level);
  if (frequencyHz < 0 || (amplitudeUnit !== 'DBM' && amplitude < 0)) throw Error('Invalid AFG settings');
  const state = await query('SOUR1:BURS:STAT?');
  if (!['0','1','ON','OFF'].includes(state)) throw Error('Invalid AFG burst status');
  const burst = state === '1' || state === 'ON';
  const phaseDeg = burst && !waveform.startsWith('PULS') ? numeric(await query('SOUR1:BURS:PHAS?')) : null;
  return {waveform, frequencyHz, amplitude, amplitudeUnit, burst, phaseDeg};
}

export async function readAfg({ip, model}, connect = createConnection) {
  if (model !== afgModel || !isIPv4(ip)) throw Error('Select an AFG model and enter a valid IPv4 address.');
  const socket = connect({host:ip, port:1026});
  const timer = setTimeout(() => socket.destroy(Error('AFG read timed out')), 5000);
  try {
    socket.setEncoding('ascii');
    const chunks = socket[Symbol.asyncIterator]();
    return await readInstek(async command => {
      socket.write(command + '\n');
      let line = '';
      while (!line.includes('\n')) {
        const {value,done} = await chunks.next();
        if (done) throw Error('AFG closed connection before replying');
        line += value;
        if (line.length > 1024) throw Error('AFG response too long');
      }
      return line.trim().toUpperCase();
    });
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}
