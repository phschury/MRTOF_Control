import net from 'node:net';

// The NHR bridge accepts one client and one outstanding SCPI line at a time.
export function readNhr({ip,port}){
 return new Promise((resolve,reject)=>{
  const socket=net.createConnection({host:ip,port});
  let identity,buffer='';
  const timer=setTimeout(()=>fail('NHR bridge timed out.'),12000);
  function fail(message){
   clearTimeout(timer);
   socket.destroy();
   reject(new Error(message));
  }
  socket.on('error',error=>fail(error.message));
  socket.on('end',()=>fail('NHR bridge closed before completing the read.'));
  socket.on('connect',()=>socket.write('*IDN?\n'));
  socket.setEncoding('utf8');
  socket.on('data',chunk=>{
   buffer+=chunk;
   if(buffer.length>2048)return fail('Oversized NHR response.');
   if(!buffer.includes('\n'))return;
   if(buffer.indexOf('\n')!==buffer.length-1)return fail('Unexpected NHR response framing.');
   const line=buffer.trim();
   buffer='';
   if(line.startsWith('ERR'))return fail(line);
   if(!identity){
    if(!/^iseg[^,]*,\s*(?:NHR|NR)\d/i.test(line))return fail('Unexpected NHR identity.');
    identity=line;
    socket.write(':MEAS:VOLT? (@0-3)\n');
    return;
   }
   const volts=line.split(',').map(item=>{
    const match=/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*V$/i.exec(item.trim());
    return match?Number(match[1]):NaN;
   });
   if(volts.length!==4||!volts.every(Number.isFinite))return fail('Expected four NHR voltages in V.');
   clearTimeout(timer);
   socket.destroy();
   resolve({identity,volts});
  });
 });
}
