// Wire addresses are 16-bit words; join without signed bitwise truncation.
export function chartFromReadback(words,outputNames){
 const word32=address=>{
  const low=words[address],high=words[address+1];
  if(!Number.isInteger(low)||low<0||low>65535||!Number.isInteger(high)||high<0||high>65535)throw Error(`Missing or invalid readback word at 0x${address.toString(16)}`);
  return low+high*65536;
 };
 const xor=word32(198);
 return {ticks:Array.from({length:64},(_,i)=>word32(i*2)),outputs:outputNames.map((output,i)=>({name:output.name,value:word32(132+2*i),xorMask:(xor>>>i)&1}))};
}
