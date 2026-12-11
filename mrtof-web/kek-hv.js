import net from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';

// DAC channel order and calibration from the crate's logfiles/DAC.xml.
const channels = [
  ['injOpen', 467.692993, -0.103],
  ['inj0', 99.9134979, 0.0515000001],
  ['inj1', 90.5519028, -0.00540000014],
  ['inj2', 90.5751038, 0.0666989982],
  ['drift', 499.700989, -0.297600001],
  ['lens', 999, 0.0430000015],
  ['ej6', 212.672806, 0.0423000008],
  ['ej5', 212.445007, -0.00249899994],
  ['ej4', 99.8600006, 0.0124000004],
  ['ej3', 212.621002, -0.0800990015],
  ['ej2', 212.600006, 0.0324000008],
  ['ej1', 91.1660004, -0.0189989991],
  ['ej0', 212.606003, -0.00430000015],
  ['ejOpen', 454.28299, 0.0170000009],
  ['spare1', 1118.80005, 0],
  ['spare2', 100, 0],
];

export const kekVoltageFieldIds = Object.freeze(channels.map(([name]) => name));

function readChannel({ip, port}, kind, channel, deadline) {
  const command = Buffer.from([0x52, kind.charCodeAt(0), 0, channel]);
  const frame = Buffer.alloc(4);
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw new Error('KEK snapshot timed out');

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({host: ip, port});
    let received = 0;
    let connected = false;

    function finish(error) {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(new Error('R' + kind + ' channel ' + channel + ': ' + error.message));
      else resolve(frame.readInt32BE());
    }

    const timer = setTimeout(() => {
      finish(new Error(connected ? 'reply timed out' : 'connection timed out'));
    }, Math.min(10000, remaining));

    socket.on('connect', () => {
      connected = true;
      socket.write(command);
    });
    socket.on('error', finish);
    socket.on('end', () => finish(new Error('incomplete reply (' + received + ' of 4 bytes)')));
    socket.on('data', chunk => {
      if (received + chunk.length > frame.length) {
        finish(new Error('expected a four-byte reply'));
        return;
      }
      chunk.copy(frame, received);
      received += chunk.length;
      if (received === frame.length) finish();
    });
  });
}

export async function readKekHv(target, onChannel) {
  const deadline = performance.now() + 90000;
  const readings = {};
  for (const [channel, [name, gain, offset]] of channels.entries()) {
    // The installed server's source under server/code uses 1e5 counts per volt.
    const dacVoltageV = await readChannel(target, 'V', channel, deadline) / 1e5;
    const temperature = await readChannel(target, 'T', 15 - channel, deadline);
    readings[name] = {
      voltageV: dacVoltageV * gain + offset,
      temperatureC: temperature / 1000 - 273.2,
    };
    onChannel?.(name, readings[name]);
  }
  return readings;
}

export function kekVoltageCommand(name, voltage) {
  const channel = channels.findIndex(([id]) => id === name);
  if (channel < 0) throw new Error('Unknown KEK voltage channel');
  const counts = Math.round(voltage * 1e5);
  if (!Number.isFinite(voltage) || counts < -0x80000000 || counts > 0x7fffffff) {
    throw new Error('Voltage is outside the KEK command range');
  }
  const command = Buffer.from([0x57, 0, channel, 0, 0, 0, 0]);
  command.writeInt32BE(counts, 3);
  return command;
}

export async function writeAndReadKekVoltage({ip, port}, command) {
  const channel = command.readUInt16BE(1);
  await new Promise((resolve, reject) => {
    const socket = net.createConnection({host: ip, port});
    function finish(error) {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    }
    const timer = setTimeout(() => finish(new Error('KEK write connection timed out')), 10000);
    socket.on('error', finish);
    socket.on('end', () => finish());
    socket.on('connect', () => socket.write(command));
    socket.resume();
  });

  // The crate closes the write connection after processing it and sends no ACK.
  await delay(500);
  const raw = await readChannel({ip, port}, 'V', channel, performance.now() + 10000);
  const [, gain, offset] = channels[channel];
  return raw / 1e5 * gain + offset;
}

export async function readKekTemperatures(target) {
  const deadline = performance.now() + 90000;
  const temperatures = {};
  for (const [channel, [name]] of channels.entries()) {
    const raw = await readChannel(target, 'T', 15 - channel, deadline);
    temperatures[name] = raw / 1000 - 273.2;
  }
  return temperatures;
}

export async function readKekCalibration(ip) {
  const host = net.isIP(ip) === 6 ? '[' + ip + ']' : ip;
  const base = new URL('http://' + host + '/webserver/');
  const signal = AbortSignal.timeout(30000);
  async function read(endpoint, channel) {
    const response = await fetch(new URL(endpoint, base), {
      method: 'POST',
      body: new URLSearchParams({ch: String(channel), num: '0'}),
      redirect: 'error',
      signal,
    });
    if (!response.ok) throw new Error(endpoint + ' channel ' + channel + ' returned HTTP ' + response.status);
    const value = (await response.text()).trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) {
      throw new Error(endpoint + ' channel ' + channel + ' returned an invalid value');
    }
    return value;
  }

  const calibration = {};
  for (const [channel, [name]] of channels.entries()) {
    const [gain, offsetMillivolts] = await Promise.all([
      read('getGain.php', channel),
      read('getOffset.php', channel),
    ]);
    calibration[name] = {gain, offsetMillivolts};
  }
  return calibration;
}
