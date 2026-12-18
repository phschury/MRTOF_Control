// Only loaded by the main control page; detached plots keep their own sizing.
(() => {
 const referenceHeight=2000, minimumWidth=960;
 const root=document.documentElement;
 function resize() {
  const scale=window.innerHeight/referenceHeight;
  root.style.setProperty('--desktop-scale',String(scale));
  root.style.setProperty('--desktop-width',Math.max(minimumWidth,root.clientWidth/scale)+'px');
  // clientHeight excludes a classic horizontal scrollbar, reserving its space.
  root.style.setProperty('--desktop-height',root.clientHeight/scale+'px');
  document.body.style.setProperty('--layout-vh',root.clientHeight/scale/100+'px');
  document.body.style.setProperty('--layout-vw',root.clientWidth/scale/100+'px');
 }
 resize();
 window.addEventListener('resize',resize);
 // A scrollbar can change clientHeight without a window resize.
 new ResizeObserver(resize).observe(root);
})();

// Deferred scripts have loaded Plotly by DOMContentLoaded.
document.addEventListener('DOMContentLoaded',async()=>{
 const {installPlotlyScale,adaptPlotlyScale}=await import('./plotly-layout-scale.js');
 installPlotlyScale(window.Plotly);
 const updatePlots=()=>{
  for(const graph of document.querySelectorAll('.js-plotly-plot')){
   adaptPlotlyScale(graph);
   graph._fullLayout?._calcInverseTransform?.(graph);
  }
 };
 updatePlots();
 window.addEventListener('resize',()=>requestAnimationFrame(updatePlots));
});
