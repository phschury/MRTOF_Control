import {elementScale} from './layout-coordinates.js';

// Plotly handles CSS transforms, but its bundled inverse-transform calculation
// omits CSS zoom. Include zoom so hover, drag zoom and pan use layout pixels.
export function adaptPlotlyScale(plot) {
 if(plot?.on&&!plot._heightScaleObserved){
  plot._heightScaleObserved=true;
  plot.on('plotly_afterplot',()=>adaptPlotlyScale(plot));
 }
 const layout=plot?._fullLayout;
 if(!layout?._calcInverseTransform||layout._calcInverseTransform._heightScaleAdapted)return;
 const original=layout._calcInverseTransform;
 layout._calcInverseTransform=function(graph) {
  // Plotly caches this matrix by bounding rectangle; avoid re-scaling a cached
  // matrix and recompute after each call so repeated drags never compound it.
  this._lastBBox=null;
  original.call(this,graph);
  const scale=elementScale(graph);
  for(let row=0;row<2;row++)this._invTransform[row]=this._invTransform[row].map(value=>value/scale);
  this._invScaleX/=scale;
  this._invScaleY/=scale;
 };
 layout._calcInverseTransform._heightScaleAdapted=true;
 layout._calcInverseTransform(plot);
}

export function installPlotlyScale(plotly) {
 const react=plotly.react;
 plotly.react=function(...args) {
  return react.apply(this,args).then(plot=>{adaptPlotlyScale(plot);return plot;});
 };
}
