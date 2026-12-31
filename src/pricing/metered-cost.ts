import { BadRequestError } from "../domain/errors.js";

// CNY totals for one billing period, after included usage. Retain fractional
// provider costs until the final CNY-fen ceiling. Never round per token.
export type MeteredCosts = {
  marginBps:number; ai:string; storage:string; compute:string;
};
const invalid=()=>new BadRequestError("请填写有效的人民币用量成本和毛利率。");
function nanos(amount:string) {
  if(typeof amount!=="string" || !/^(0|[1-9][0-9]{0,8})(\.[0-9]{1,9})?$/.test(amount))throw invalid();
  const [yuan,part=""]=amount.split(".");
  return BigInt(yuan!)*1000000000n+BigInt(part.padEnd(9,"0"));
}
export function meteredEstimate(input:MeteredCosts) {
  if(!input || Object.keys(input).sort().join(",")!=="ai,compute,marginBps,storage" ||
     !Number.isSafeInteger(input.marginBps) || input.marginBps<0 || input.marginBps>=10000)throw invalid();
  const cost=nanos(input.ai)+nanos(input.storage)+nanos(input.compute);
  // 1 fen = 10,000,000 nano-yuan. Divide by (1 - margin) exactly.
  const divisor=1000n*BigInt(10000-input.marginBps);
  const price=(cost+divisor-1n)/divisor;
  return {costNanoCny:String(cost),priceMinor:String(price),marginBps:input.marginBps,chargeEnabled:false as const};
}
