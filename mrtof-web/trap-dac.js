import net from 'node:net';
import {trapDacRows, validateTrapDacConnections, trapVoltageCounts} from './public/trap-voltages.js';

// Server2.c, lines 204–241 and 616–617: one R request per TCP socket.
// The address byte is 16 * DAC number + channel. The reply is one signed
// int16 in network byte order, representing hundredths of a volt.
export function readTrapDacChannel(target, dac, channel, {connect = net.createConnection, timeoutMs = 2500} = {}) {
  if (!Number.isInteger(dac) || dac < 0 || dac > 15 ||
      !Number.isInteger(channel) || channel < 0 || channel > 3) {
    throw new Error('Invalid trap DAC read address.');
  }
  const command = Buffer.from([0x52, 16 * dac + channel]);
  return new Promise((resolve, reject) => {
    const socket = connect({host: target.ip, port: target.port});
    const frame = Buffer.alloc(2);
    let received = 0, connected = false, done = false;
    const timer = setTimeout(() => finish(new Error(connected ? 'reply timed out' : 'connection timed out')), timeoutMs);
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(new Error('DAC ' + dac + ' channel ' + channel + ': ' + error.message));
      else resolve(frame.readInt16BE(0) / 100);
    }
    socket.on('connect', () => {
      connected = true;
      socket.write(command);
    });
    socket.on('data', chunk => {
      if (done) return;
      if (received + chunk.length > frame.length) return finish(new Error('expected exactly two reply bytes'));
      chunk.copy(frame, received);
      received += chunk.length;
    });
    socket.on('end', () => {
      if (received !== frame.length) finish(new Error('incomplete reply (' + received + ' of 2 bytes)'));
      else finish();
    });
    socket.on('error', finish);
    socket.on('close', () => {
      if (!done) finish(new Error('connection closed without a complete reply'));
    });
  });
}

// Server2.c W case: write ASCII W, one address byte, then a signed
// network-order int16. The connection closes with no acknowledgement body.
export function writeTrapDacChannel(target, dac, channel, voltage, {
  connect = net.createConnection, timeoutMs = 10000,
} = {}) {
  if (!Number.isInteger(dac) || dac < 0 || dac > 15 ||
      !Number.isInteger(channel) || channel < 0 || channel > 3) {
    throw new Error('Invalid trap DAC write address.');
  }
  const command = Buffer.alloc(4);
  command[0] = 0x57;
  command[1] = 16 * dac + channel;
  command.writeInt16BE(trapVoltageCounts(voltage), 2);
  return new Promise((resolve, reject) => {
    const socket = connect({host: target.ip, port: target.port});
    let sent = false, done = false;
    const timer = setTimeout(() => finish(new Error(sent ? 'write completion timed out' : 'connection timed out')), timeoutMs);
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(new Error('DAC ' + dac + ' channel ' + channel + ': ' + error.message +
        (sent ? ' The write may have reached the device; read back before retrying.' : '')));
      else resolve();
    }
    socket.on('connect', () => {
      sent = true;
      socket.write(command);
    });
    socket.on('data', chunk => {
      if (chunk.length) finish(new Error('unexpected write response; expected connection close'));
    });
    socket.on('end', () => sent ? finish() : finish(new Error('connection closed before sending')));
    socket.on('error', finish);
    socket.on('close', () => {
      if (!done) finish(new Error('connection closed without confirming end of stream'));
    });
  });
}

export async function writeAndReadTrapDacChannel(target, dac, channel, voltage, {
  writeChannel = writeTrapDacChannel, readChannel = readTrapDacChannel,
} = {}) {
  const setpoint = trapVoltageCounts(voltage) / 100;
  await writeChannel(target, dac, channel, setpoint);
  try {
    const readback = await readChannel(target, dac, channel);
    if (!Number.isFinite(readback)) throw Error('invalid reply');
    return {setpoint, readback};
  } catch (error) {
    throw new Error('Write was sent, but readback failed: ' + error.message + '. Device state is unverified; use Read before retrying.');
  }
}

export function trapDacReadPlan(connections) {
  const validated = validateTrapDacConnections(connections);
  return trapDacRows.flatMap(row => {
    const {dac, channels} = validated[row.id];
    if (dac === null) return [];
    return Object.entries(row.fields).flatMap(([phase, fieldId]) =>
      channels[phase] === null ? [] : [{fieldId, dac, channel: channels[phase]}]);
  });
}

export async function readTrapDacSnapshot(target, connections, {
  readChannel = readTrapDacChannel,
  deadlineMs = 90000,
  onProgress = () => {},
} = {}) {
  const plan = trapDacReadPlan(connections);
  const deadline = performance.now() + deadlineMs;
  const readings = {};
  let completed = 0;
  // Server2 accepts and serves one connection at a time. Stop on the first
  // failure: do not retry and do not publish an incomplete snapshot.
  for (const {fieldId, dac, channel} of plan) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error('Trap DAC readback deadline exceeded.');
    readings[fieldId] = await readChannel(target, dac, channel, {timeoutMs: Math.min(2500, remaining)});
    if (!Number.isFinite(readings[fieldId])) throw new Error('Invalid trap DAC readback.');
    onProgress({completed: ++completed, total: plan.length});
  }
  return readings;
}
