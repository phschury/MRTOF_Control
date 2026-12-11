export function plotTiming(element, {period,bands,rows}, source, lptRoles) {
 const margin={l:lptRoles ? 216 : 106,r:18,t:34,b:48};
 const yRange=[-rows.length+0.45,0.65];
 if(lptRoles){
  const controls=lptRoles[0].parentElement;
  controls.style.top=margin.t+'px';
  controls.style.bottom=margin.b+'px';
  for(const [index,pair] of ['rQT','fQT'].entries()){
   const first=rows.findIndex(row=>row.name===pair+' A');
   const second=rows.findIndex(row=>row.name===pair+' B');
   const select=lptRoles[index];
   select.hidden=first<0||second<0;
   const midpoint=-(first+second)/2+0.19;
   select.style.top=100*(yRange[1]-midpoint)/(yRange[1]-yRange[0])+'%';
  }
 }
 const phaseOpacity=parseFloat(getComputedStyle(element).getPropertyValue('--phase-opacity'))/100;
 const toMilliseconds=tick=>tick/200_000;
 const ttl=rows.find(row=>row.name==='FT eje (TTL)');
 const ftA=rows.findIndex(row=>row.name==='FT A');
 const ftB=rows.findIndex(row=>row.name==='FT B');
 const shapes=bands.map(({on,off,firstRow,lastRow,color})=>({
  type:'rect',layer:'below',line:{width:0},
  x0:toMilliseconds(on),x1:toMilliseconds(off),
  y0:-lastRow-0.31,y1:-firstRow+0.54,fillcolor:color,opacity:phaseOpacity,
 }));
 if(ttl&&ftA>=0&&ftB>=0){
  const y0=-Math.max(ftA,ftB)-0.31;
  const y1=-Math.min(ftA,ftB)+0.54;
  const dashCount=20;
  // Twenty dashes with nineteen equal gaps fill the colored region.
  const dashLength=(y1-y0)/(2*dashCount-1);
  ttl.levels.forEach((level,index)=>{
   // At the chart origin, the previous level is the last interval of the cycle.
   if(level!==1||ttl.levels.at(index-1)!==0)return;
   const x=toMilliseconds(ttl.times[index]);
   for(let dash=0;dash<dashCount;dash++){
    shapes.push({
     type:'line',layer:'between',x0:x,x1:x,
     y0:y0+2*dash*dashLength,
     y1:dash===dashCount-1?y1:y0+(2*dash+1)*dashLength,
     line:{color:'#52657a',width:1.5},
    });
   }
  });
 }
 const traces=rows.map(({name,times,levels},row)=>{
  // Repeat the final level so the last step reaches the end of the cycle.
  const states=[...levels,levels.at(-1)];
  return {
   type:'scatter',mode:'lines',name,
   x:times.map(toMilliseconds),y:states.map(level=>-row+level*0.38),
   customdata:states,
   line:{shape:'hv',color:'#172839',width:1.5,simplify:false},
   hovertemplate:'%{fullData.name}<br>%{x:.6f} ms · Logic %{customdata}<extra></extra>',
  };
 });
 return window.Plotly.react(element,traces,{
  dragmode:'zoom',hovermode:'closest',showlegend:false,
  uirevision:JSON.stringify([source,period]),
  plot_bgcolor:'#fff',paper_bgcolor:'#fff',
  margin,
  font:{family:'system-ui, sans-serif',color:'#23364a',size:12},
  xaxis:{
   title:{text:'Time (ms)'},range:[0,toMilliseconds(period)],exponentformat:'none',
   gridcolor:'#e1e8f0',zeroline:false,
  },
  yaxis:{
   fixedrange:true,range:yRange,
   tickvals:rows.map((_,row)=>-row+0.19),ticktext:rows.map(row=>row.name),
   showgrid:false,zeroline:false,
  },
  shapes,
 },{
  responsive:true,doubleClick:'reset',displaylogo:false,
  modeBarButtonsToRemove:['pan2d','autoScale2d','toImage','select2d','lasso2d'],
 });
}
