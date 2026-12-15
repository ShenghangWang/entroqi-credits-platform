import type {Database,DatabaseClient} from '../db/pool.js';
import {BadRequestError,ConflictError} from '../domain/errors.js';
import {action,decode,finish} from '../pricing/bundle-rules.js';
import {logBenefit} from './audit.js';

export async function safetyPeriod(c:DatabaseClient,at=Number.MAX_SAFE_INTEGER,edit=false){
  const row=(await c.query<{revision:number;payload:string|{days:number}}>(`select revision,payload from benefit_controls
    where scope_key='referral-hold' and recorded_ms<=$1 order by revision desc limit 1 `+(edit?'for update':'for share'),[at])).rows[0];
  return {revision:row?.revision??0,days:row?decode<{days:number}>(row.payload).days:7};
}

export async function setSafetyPeriod(db:Database,actor:string,input:{days:number;revision:number;reason:string;idempotencyKey:string;confirmed:boolean}){
  if(!Number.isInteger(input.days)||input.days<7||input.days>365||input.confirmed!==true||
      input.reason.trim().length<5||input.reason.length>300)throw new BadRequestError('请核对安全期和调整依据。');
  return db.withTransaction(async c=>{
    const prior=await action(c,actor,input.idempotencyKey,{kind:'safety',input});
    if(prior)return prior;
    const current=await safetyPeriod(c,Number.MAX_SAFE_INTEGER,true);
    if(current.revision!==input.revision)throw new ConflictError('请刷新安全期设置。');
    const change={days:input.days,revision:input.revision+1};
    await c.query(`insert into benefit_controls(scope_key,revision,actor,reason,payload,recorded_ms)
      values('referral-hold',$1,$2,$3,$4,$5)`,[change.revision,actor,input.reason.trim(),{days:input.days},Date.now()]);
    await logBenefit(c,actor,'commission.hold','referral-hold',input.reason,change);
    await finish(c,actor,input.idempotencyKey,change);
    return change;
  });
}

// Called with the payment row locked, before the first provider refund request.
// Taking the payee lock serializes with both payout request and manual clearing.
export async function freezeRefund(c:DatabaseClient,id:string,now:number){
  const row=(await c.query<{payee_id:string|null}>(`select payee_id from referral_quotes where quote_id=$1
    and sale_state='paid' for update`,[id])).rows[0];
  if(!row)return;
  if(row.payee_id){
    await c.query('select id from users where id=$1 for update',[row.payee_id]);
    await c.query("update commission_requests set state='void',resolved_ms=$1 where payee_id=$2 and state='requested'",[now,row.payee_id]);
  }
  await c.query("update referral_quotes set sale_state='refund_pending' where quote_id=$1",[id]);
}
