import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {elementScale,layoutRect} from '../public/layout-coordinates.js';
import {plotPosition} from '../public/mcs-fit-ui.js';
import {rateContextRegion} from '../public/mcs-spectrum.js';
import {createApp} from '../server.js';

test('height scaling preserves proportions, reserves scrollbar height and permits horizontal overflow',async()=>{
 const source=await readFile(new URL('../public/desktop-layout.js',import.meta.url),'utf8');
 const properties=new Map();
 const style={setProperty:(key,value)=>properties.set(key,value)};
 const root={clientWidth:960,clientHeight:2000,style};
 let resize;
 const window={innerHeight:2000,addEventListener:(_,callback)=>{resize=callback;}};
 runInNewContext(source,{window,document:{documentElement:root,body:{style},addEventListener(){}},ResizeObserver:class{observe(){}}});
 const initial=Number(properties.get('--desktop-scale'));
 window.innerHeight=720;root.clientWidth=200;root.clientHeight=705;resize();
 const scale=Number(properties.get('--desktop-scale'));
 assert.equal(scale/initial,720/2000);
 assert(Math.abs(parseFloat(properties.get('--desktop-width'))*scale-345.6)<1e-9);
 assert.equal(parseFloat(properties.get('--desktop-height'))*scale,705);
 root.clientWidth=640;resize();
 assert.equal(parseFloat(properties.get('--desktop-width'))*scale,640);
});

test('ROI and rate-axis hit tests use layout coordinates at small and large scales',()=>{
 for(const scale of [.36,1,2]){
  const plot={offsetWidth:320,_fullLayout:{xaxis:{_offset:60,_length:200,p2d:x=>x},yaxis:{_offset:30,_length:100}},
   getBoundingClientRect:()=>({left:100*scale,top:50*scale,width:320*scale,height:160*scale})};
  const point=(x,y)=>({clientX:x*scale,clientY:y*scale});
  assert.equal(elementScale(plot),scale);
  assert.deepEqual(layoutRect(plot),{left:100,top:50,width:320,height:160});
  assert.equal(plotPosition(plot,point(210,100)).x,50);
  assert.equal(plotPosition(plot,point(130,100)),null);
  assert.equal(rateContextRegion(plot,point(130,100)),'left');
  assert.equal(rateContextRegion(plot,point(210,100)),'plot');
  assert.equal(rateContextRegion(plot,point(390,100)),'right');
 }
});

test('desktop layout and coordinate modules are served by the application',async()=>{
 const server=createApp({live:false});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const base=`http://127.0.0.1:${server.address().port}`;
  for(const path of ['/desktop-layout.css','/desktop-layout.js','/layout-coordinates.js','/plotly-layout-scale.js']){
   const response=await fetch(base+path);
   assert.equal(response.status,200,path);
   assert((await response.text()).length>100);
  }
 }finally{await new Promise(resolve=>server.close(resolve));}
});


test('Plotly inverse coordinates compensate zoom without accumulating across drags',async()=>{
 const {adaptPlotlyScale}=await import('../public/plotly-layout-scale.js');
 const graph={offsetWidth:100,getBoundingClientRect:()=>({width:50}),_fullLayout:{
  _calcInverseTransform(){this._invTransform=[[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]];this._invScaleX=1;this._invScaleY=1;},
 }};
 adaptPlotlyScale(graph);
 for(let i=0;i<3;i++){
  graph._fullLayout._calcInverseTransform(graph);
  assert.equal(graph._fullLayout._invTransform[0][0],2);
  assert.equal(graph._fullLayout._invTransform[1][1],2);
  assert.equal(graph._fullLayout._invScaleX,2);
 }
});
