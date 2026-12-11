const {parentPort, workerData}=require('node:worker_threads');
try {
 const {fitPeak}=require('./fit-engine.cjs');
 parentPort.postMessage({ok:true,fit:fitPeak(workerData)});
} catch(error) {
 const message=error.code==='MODULE_NOT_FOUND'&&error.message.includes('fitaddon.node')
  ? 'MPFIT native addon is not built. Run npm run build:native in mrtof-web.' : error.message;
 parentPort.postMessage({ok:false,error:message});
}
