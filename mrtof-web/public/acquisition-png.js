// Freeze the actual controls before the server advances Run# or the operator edits the next run.
export async function captureAcquisitionPanel(panel) {
 const copy=panel.cloneNode(true);
 let extraHeight=0;
 const live=panel.querySelectorAll('input,textarea,option');
 copy.querySelectorAll('input,textarea,option').forEach((field,i)=>{
  const original=live[i];
  if(field.tagName==='OPTION')field.toggleAttribute('selected',original.selected);
  else if(field.tagName==='TEXTAREA'){
   field.textContent=original.value;
   const overflow=original.scrollHeight-original.clientHeight;
   if(overflow>0){
    field.style.height=(original.offsetHeight+overflow+6)+'px';
    extraHeight+=overflow+6;
   }
  }
  else {
   field.setAttribute('value',original.value);
   field.toggleAttribute('checked',original.checked);
  }
 });
 copy.querySelectorAll('dialog,#acquisitionRunStatus,#panelPngStatus,#panelPngResult').forEach(node=>node.remove());
 const width=Math.ceil(Math.max(panel.scrollWidth+2,panel.getBoundingClientRect().width));
 const height=extraHeight+Math.ceil(Math.max(panel.scrollHeight+2,panel.getBoundingClientRect().height));
 if(!panel.offsetWidth||!panel.offsetHeight||width*height>16000000)throw Error('Unsupported panel size.');
 const styles=document.createElement('style');
 styles.textContent=Array.from(document.styleSheets)
  .filter(sheet=>sheet.href?.endsWith('/style.css'))
  .flatMap(sheet=>Array.from(sheet.cssRules,rule=>rule.cssText)).join('\n');
 const body=document.createElement('body');
 body.style.cssText='margin:0;padding:0;display:block';
 body.append(styles,copy);
 const markup=new XMLSerializer().serializeToString(body);
 const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject width="100%" height="100%">${markup}</foreignObject></svg>`;
 const image=new Image();
 image.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
 await image.decode();
 const canvas=document.createElement('canvas');
 canvas.width=width;
 canvas.height=height;
 canvas.getContext('2d').drawImage(image,0,0);
 return canvas.toDataURL('image/png');
}
