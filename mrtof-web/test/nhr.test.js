import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {once} from 'node:events';
import {readNhr} from '../nhr.js';

test('NHR bridge queries are sequential and reject incomplete voltage sets and errors',async t=>{
 const commands=[];
 let reply='-1.2E+2V, 0V, 1.5 V, +3V';
 const server=net.createServer(socket=>{
  socket.on('data',data=>{
   commands.push(data.toString());
   if(data.toString()==='*IDN?\n')socket.write('iseg Spezialelektronik GmbH,NR4260r,123456,1.0\r\n');
   else socket.write(reply+'\n');
  });
 });
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 t.after(()=>server.close());
 const read=()=>readNhr({ip:'127.0.0.1',port:server.address().port});
 assert.deepEqual((await read()).volts,[-120,0,1.5,3]);
 assert.deepEqual(commands,['*IDN?\n',':MEAS:VOLT? (@0-3)\n']);
 reply='1V,2V';
 await assert.rejects(read(),/four NHR voltages/);
 reply='ERR busy';
 await assert.rejects(read(),/ERR busy/);
});
