// DOM rectangles/pointer positions use viewport pixels; Plotly axes and CSS
// offsets use unzoomed layout pixels. Keep both in the same coordinate space.
export function elementScale(element) {
 const width=element.offsetWidth;
 return width>0?element.getBoundingClientRect().width/width:1;
}
export function layoutRect(element) {
 const rect=element.getBoundingClientRect(), scale=elementScale(element);
 return {left:rect.left/scale,top:rect.top/scale,width:rect.width/scale,height:rect.height/scale};
}
