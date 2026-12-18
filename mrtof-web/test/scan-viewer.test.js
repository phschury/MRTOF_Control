import test from 'node:test';
import assert from 'node:assert/strict';
import {parseScanFile, scanComparison, scanFileStyle} from '../public/scan-viewer.js';
import {scanTofShift} from '../public/trap-voltages.js';

const header = [
 'MCS filename\trun.mpa',
 'flat AFG\tfrequency_Hz\t1000000',
 'LIVE\tCool · Flat Trap · F4\tV\tTAG1\tROI_us\t100\t102',
 '',
 'value\trate_Hz\trate_Hz_uncertainty\tcenter_us\tcenter_us_uncertainty\tFWHM_ns\tskewness_percent\ttemperature_C\tcenter_source',
].join('\r\n');
const first = '-1\t35\t2\t101\t0.002\t8\t7\t21\tDEG';
const second = '0\t15\t1\t101.125\tNAN\tNAN\tNAN\t20\tcentroid';

test('saved DC scans keep all five metrics, units, uncertainty and gaps',()=>{
 const scan=parseScanFile([header,first,second,''].join('\r\n'));
 assert.equal(scan.parameter,'flat-cool-f4');
 assert.equal(scan.tag,'TAG1');
 assert.deepEqual([scan.lower,scan.upper],[-1,0]);
 assert.equal(scan.rows[0].rate_Hz_uncertainty,2);
 assert.equal(scan.rows[0].skewness_percent,7);
 assert.equal(scan.rows[1].temperature_C,20);
 assert.equal(scan.rows[1].FWHM_ns,null);
 assert.deepEqual(scanTofShift(scan.rows),{y:[0,125],errors:[0,null]});
});

test('one-point RF scans and LF line endings are supported',()=>{
 const text=header.replace('LIVE\tCool · Flat Trap · F4\tV','SIMULATION\tFlat · Phase\t°');
 const scan=parseScanFile('\uFEFF'+text.replaceAll('\r','')+'\n'+first);
 assert.equal(scan.parameter,'flat-phase');
 assert.equal(scan.rows.length,1);
 assert.equal(scan.unit,'°');
});

test('viewer rejects unrelated, empty or broken scan files',()=>{
 assert.throws(()=>parseScanFile('not a scan'));
 assert.throws(()=>parseScanFile(header),/no completed/i);
 assert.throws(()=>parseScanFile(header+'\n1\t2'),/incomplete/i);
 assert.throws(()=>parseScanFile(header+'\n'+first.replace('-1','NAN')),/Invalid value/);
});

test('overlays span all files and preserve offsets and independent uncertainties',()=>{
 const a={...parseScanFile(header+'\n'+first),id:'a'};
 const b={...parseScanFile(header+'\n'+first.replace('-1','3').replace('101','101.25')),id:'b'};
 const comparison=scanComparison([a,b]);
 assert.deepEqual([comparison.lower,comparison.upper],[-1,3]);
 assert.deepEqual(scanTofShift(b.rows,comparison.rows[0]),{y:[250],errors:[Math.hypot(.002,.002)*1000]});
 assert.throws(()=>scanComparison([a,{...b,parameter:'other'}]),/same scan parameter/);
 assert.throws(()=>scanComparison([a,{...b,unit:'mV'}]),/same scan parameter/);
});

test('legacy uncertainty placeholders before temperature do not shift viewer measurements',()=>{
 const legacy=header.replace('value\t','value\tvalue_uncertainty\tstart_UTC\tstart_UTC_uncertainty\t');
 const point=first.replace('-1\t','-1\tNAN\t2026-12-16T00:00:00Z\tNAN\t');
 assert.deepEqual(parseScanFile(legacy+'\n'+point),parseScanFile(header+'\n'+first));
});

test('overlay keys distinguish files by line pattern and marker together',()=>{
 const styles=Array.from({length:36},(_,slot)=>scanFileStyle(slot));
 assert.equal(new Set(styles.map(s=>s.dash+s.symbol)).size,36);
 assert.equal(new Set(styles.map(s=>s.stroke+s.glyph)).size,36);
 assert.equal(styles[0].dash,'solid');
 assert.deepEqual(styles.slice(0,3).map(s=>[s.symbol,s.dash]),
  [['circle','solid'],['square','dash'],['diamond','dot']]);
});

test('hiding the first file preserves the comparison range and ToF reference',()=>{
 const scans=[first,second].map((row,id)=>({...parseScanFile(header+'\n'+row),id,hidden:false}));
 const before=scanComparison(scans);
 scans[0].hidden=true;
 const after=scanComparison(scans);
 assert.equal(after.id,before.id);
 assert.deepEqual([after.lower,after.upper],[-1,0]);
 assert.equal(after.scans.length,2);
 assert.deepEqual(scanTofShift(after.scans[1].rows,after.rows[0]).y,[125]);
});
