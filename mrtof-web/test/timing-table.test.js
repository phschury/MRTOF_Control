import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {renderFpgaTimings} from '../public/timing-table.js';
import {createApp} from '../server.js';

function tableBody(){
 const doc={createElement(tag){
  return {tag,children:[],append(child){this.children.push(child);},replaceChildren(...children){this.children=children;}};
 }};
 return Object.assign(doc.createElement('tbody'),{ownerDocument:doc});
}
const values=body=>body.children.map(row=>row.children.map(cell=>cell.textContent));

test('Timing Controls has one FPGA Timing Panel with Parameter, Read and Calc rows',async()=>{
 const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
 assert.equal((html.match(/FPGA Timing Panel \(µs\)/g)||[]).length,1);
 assert.doesNotMatch(html,/Calc Timing Panel/);
 assert.match(html,/<tbody id="fpgaTimings">\s*<tr><th scope="row">Parameter<\/th><\/tr>\s*<tr><th scope="row">Read<\/th><\/tr>\s*<tr><th scope="row">Calc<\/th><\/tr>\s*<\/tbody>/);
 assert.ok(html.indexOf('id="duration-heading"')<html.indexOf('id="chartTitle"'));
 assert.ok(html.indexOf('id="chartTitle"')<html.indexOf('id="fpgaTimingTitle"'));
});

test('Server serves the combined timing table module',async()=>{
 const handler=createApp({live:false}).listeners('request')[0];
 const response={};
 await handler({method:'GET',url:'/timing-table.js',headers:{host:'localhost'}},{
  writeHead(status,headers){Object.assign(response,{status,headers});},
  end(body){response.body=body;},
 });
 assert.equal(response.status,200);
 assert.equal(response.headers['Content-Type'],'text/javascript');
 assert.match(response.body.toString(),/export function renderFpgaTimings/);
});

test('FPGA timing table retains row alignment, precision and missing values',()=>{
 const body=tableBody();
 const read={BN_on:0,Period:100.005,veto_on_1:40};
 renderFpgaTimings(body,{}, {Period:100,BN_on:2});
 assert.deepEqual(values(body),[['Parameter','Period','BN_on'],['Read','—','—'],['Calc','100.000','2.000']]);
 renderFpgaTimings(body,read,{Period:100,BN_on:2});
 assert.deepEqual(values(body),[['Parameter','Period','BN_on','veto_on_1'],['Read','100.005','0.000','40.000'],['Calc','100.000','2.000','—']]);
 renderFpgaTimings(body,read,{Period:200,BN_on:null,veto_on_1:45});
 assert.deepEqual(values(body),[['Parameter','Period','BN_on','veto_on_1'],['Read','100.005','0.000','40.000'],['Calc','200.000','—','45.000']]);
 assert.equal(body.children.length,3);
 assert.ok(body.children.every(row=>row.tag==='tr'&&row.children[0].scope==='row'&&row.children.length===4));
 assert.ok(body.children[0].children.slice(1).every(cell=>cell.tag==='th'&&cell.scope==='col'));
 assert.ok(body.children.slice(1).every(row=>row.children.slice(1).every(cell=>cell.tag==='td')));
});
