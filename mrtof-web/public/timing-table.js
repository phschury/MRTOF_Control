// Keep calculated and last-read timing values aligned by parameter name.
export function renderFpgaTimings(body,read,calc){
 const doc=body.ownerDocument;
 const names=[...new Set([...Object.keys(calc),...Object.keys(read)])];
 const format=value=>value==null?'—':value.toFixed(3);
 const rows=['Parameter','Read','Calc'].map((heading,index)=>{
  const row=doc.createElement('tr');
  const label=doc.createElement('th');
  label.scope='row';
  label.textContent=heading;
  row.append(label);
  for(const name of names){
   const cell=doc.createElement(index===0?'th':'td');
   if(index===0)cell.scope='col';
   cell.textContent=index===0?name:format((index===1?read:calc)[name]);
   row.append(cell);
  }
  return row;
 });
 body.replaceChildren(...rows);
}
