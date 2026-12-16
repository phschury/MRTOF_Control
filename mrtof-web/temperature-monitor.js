import net from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';

export const TEMPERATURE_MONITOR_PORT = 5001;

export async function readMrtofTemperature(target, startMs, endMs, options) {
 const start = Math.floor(startMs / 1000);
 const end = Math.floor(endMs / 1000);
 // TVread4 rejects ranges ending in its current second. Wait for the
 // spectrum read's second to pass without shifting the requested interval.
 const waitMs = (end + 1) * 1000 - Date.now();
 if (waitMs > 0) await delay(waitMs);
 return requestTemperature(target, start, end, options);
}

export function readLatestTemperature(target, options) {
 // Equal future timestamps select TVread4's in-memory reading immediately.
 const future = Math.floor(Date.now() / 1000) + 86400;
 return requestTemperature(target, future, future, options);
}

export async function readTemperatureWithFallback(target, startMs, endMs, options) {
 const history = await readMrtofTemperature(target, startMs, endMs, options).catch(() => null);
 return history ?? readLatestTemperature(target, options);
}

function requestTemperature(target, start, end, {
 connect = net.createConnection, timeoutMs = 2500,
} = {}) {
 const request = Buffer.alloc(17);
 request[0] = 0x48;
 request.writeBigUInt64BE(BigInt(start), 1);
 request.writeBigUInt64BE(BigInt(end), 9);

 return new Promise((resolve, reject) => {
  const socket = connect({host: target.ip, port: target.port});
  const reply = Buffer.alloc(8);
  let received = 0, done = false;
  const timer = setTimeout(() => finish(Error('Temperature monitor timed out')), timeoutMs);
  function finish(error, result) {
   if (done) return;
   done = true;
   clearTimeout(timer);
   socket.destroy();
   if (error) reject(error);
   else resolve(result);
  }
  socket.on('connect', () => socket.write(request));
  socket.on('data', chunk => {
   if (done) return;
   if (received + chunk.length > reply.length) return finish(Error('Expected an eight-byte H reply'));
   chunk.copy(reply, received);
   received += chunk.length;
   if (received !== reply.length) return;
   const temperatureC = reply.readFloatBE(0);
   const temperatureSigmaC = reply.readFloatBE(4);
   finish(null, Number.isFinite(temperatureC) && Number.isFinite(temperatureSigmaC)
    ? {temperatureC, temperatureSigmaC} : null);
  });
  socket.on('error', finish);
  socket.on('close', () => finish(Error('Incomplete H reply (' + received + ' of 8 bytes)')));
 });
}
