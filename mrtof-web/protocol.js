import net from 'node:net';
export const addresses = [...Array.from({length:128},(_,i)=>i),...Array.from({length:32},(_,i)=>132+i),198,199];
export const hex=(v,n)=>v.toString(16).padStart(n,'0').toUpperCase();
export function config(b) {
 if (!b || !net.isIP(b.ip) || !Number.isInteger(b.port) || b.port<1 || b.port>65535) throw Error('Enter a literal device IP and port 1–65535');
 return {ip:b.ip,port:b.port};
}
export function compile(b) {
 if (!Array.isArray(b.ticks)||b.ticks.length!==64||b.ticks.some(v=>!Number.isInteger(v)||v<0||v>0xffffffff)) throw Error('Exactly 64 unsigned 32-bit integer ticks required');
 const [period,p]=b.ticks;
 if(period<2||p<1||p>=period||b.ticks.slice(2).some(v=>v>=period)) throw Error('Require 0 < p < period and all edges within period; wrapping uses on > off');
 return splitRegisterWords(b.ticks);
}
export function splitRegisterWords(ticks) {
 return ticks.flatMap((value,slot)=>[
  {address:slot*2,value:value%65536},
  {address:slot*2+1,value:Math.floor(value/65536)},
 ]);
}
export function exchange(target,commands,{timeout=2500}={}) {
 return new Promise((resolve,reject)=>{
  const socket=net.createConnection({host:target.ip,port:target.port});let buffer='',index=0,replies=[],done=false,receivedBytes=0,connected=false;
  const finish=(err)=>{if(done)return;done=true;clearTimeout(deadline);socket.destroy();err?reject(err):resolve(replies);};
  const fail=(code,reason)=>{
   const error=Error(`${target.ip}:${target.port} — ${reason}`);
   error.code=code;error.details={target,connected,completed:replies.length,total:commands.length,command:commands[index]?.trim(),partialReply:buffer.slice(0,80)};
   finish(error);
  };
  const deadline=setTimeout(()=>fail('TRANSACTION_TIMEOUT','Transaction deadline exceeded. No retry performed.'),Math.min(120000,(commands.length+1)*timeout));
  const send=()=>{socket.setTimeout(timeout);socket.write(commands[index]);};
  socket.on('connect',()=>{connected=true;send();});
  socket.on('error',error=>{const hints={ECONNREFUSED:'Connection refused. Check the device IP, TCP port and whether its FPGA bridge is running.',EHOSTUNREACH:'Device unreachable. Check network routing and the device address.',ENETUNREACH:'Network unreachable. Check the computer network connection.',ETIMEDOUT:'Connection timed out. Check the address, routing and firewall.'};fail(error.code||'TCP_ERROR',hints[error.code]||error.message);});
  socket.setTimeout(timeout);
  socket.on('timeout',()=>fail('DEVICE_TIMEOUT',connected?'Connected, but no complete reply arrived within '+timeout+' ms. Check that this is the direct FPGA register port (legacy default 4001), not the high-level LabVIEW server.':'No TCP connection established within '+timeout+' ms. Check IP, port, network and firewall.'));
  socket.on('end',()=>fail('DEVICE_EOF','Device closed the connection before all replies arrived. Check the port and protocol.'));
  socket.on('data',data=>{
   receivedBytes+=data.length;buffer+=data.toString('latin1');if(receivedBytes>256)return fail('INVALID_REPLY','Reply exceeds 256 bytes; expected one four-digit hexadecimal word.');
   // Original Python uses strip('\r'); tolerate bridge CR/LF padding across TCP chunks.
   // Empty separators never count as replies or advance to the next command.
   buffer=buffer.replace(/^[\r\n]+/,'');
   // Some installed bridges send CR + four hex digits with no trailing CR.
   // The documented 16-bit word has a fixed width, so no idle-time guess is needed.
   if(buffer.length<4){
    if(buffer && !/^[0-9a-fA-F]+$/.test(buffer))return fail('INVALID_REPLY',`Invalid reply prefix ${JSON.stringify(buffer)}; expected four hexadecimal digits.`);
    return;
   }
   const frame=buffer.slice(0,4);
   buffer=buffer.slice(4).replace(/^[\r\n]+/,'');
   if(!/^[0-9a-fA-F]{4}$/.test(frame)||buffer.length)return fail('INVALID_REPLY',`Invalid or unsolicited reply ${JSON.stringify((frame+buffer).slice(0,80))}; expected one four-digit hexadecimal word.`);
   replies.push(parseInt(frame,16));receivedBytes=0;index++;if(index===commands.length)finish();else send();
  });
 });
}
