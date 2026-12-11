import {execFile} from 'node:child_process';

export function nasAdminRequest(req,port) {
 const host=req.headers.host??'';
 return !!port && req.socket?.localPort===port &&
  ['127.0.0.1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
  /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(host) &&
  (req.method==='GET'||req.headers.origin==='http://'+host);
}

export function connectNas(input) {
 const {share,username,password,domain=''}=input??{};
 if(typeof share!=='string'||share.length>255||!/^\/\/[a-z0-9][a-z0-9.-]*\/[a-z0-9_.$-]+$/i.test(share))
  throw Error('Enter an SMB share such as //nas.example.org/data.');
 if(![username,password,domain].every(value=>typeof value==='string'&&value.length<=1024&&!/[\r\n\0]/.test(value))||
    !username.trim()||!password)throw Error('Enter a NAS username and password.');
 return new Promise((resolve,reject)=>{
  const child=execFile('/usr/bin/sudo',['-n','/usr/local/sbin/mrtof-connect-nas','--web'],
   {timeout:45000,maxBuffer:8192,cwd:'/'},(error,stdout)=>{
    let result;
    try{result=JSON.parse(stdout);}
    catch{
     reject(Error('NAS helper did not respond. Check its installation and sudo permission on the Pi.'));
     return;
    }
    if(error||result.mountPoint!=='/mnt/mrtof-data'){
     reject(Error(result.error||'The NAS mount could not be confirmed.'));
     return;
    }
    resolve({mountPoint:result.mountPoint});
   });
  child.stdin.on('error',()=>{}); // execFile reports a helper that exits early.
  child.stdin.end(JSON.stringify({share,username,password,domain}));
 });
}
