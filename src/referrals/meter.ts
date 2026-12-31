import type {Database,DatabaseClient} from '../db/pool.js';
import {BadRequestError,ConflictError,ForbiddenError} from '../domain/errors.js';
import {active,type CommercialPrincipal} from '../pricing/commercial-service.js';
import {calendarPeriodEnd} from '../pricing/subscription-terms.js';
import type {FastifyInstance} from 'fastify';
import {timingSafeEqual,createHash} from 'node:crypto';
import type {ServiceCredential} from '../private-api.js';

type Term={credits:number;months:number;starts:number;ends:number;anchor_day:number;storage_mib:number;storage_rate:number;kind:string};
export async function balance(c:DatabaseClient,subject:string,application:string,now:number,lock=false){
  const terms=(await c.query<Term>(`select credits,months,starts,ends,anchor_day,storage_mib,storage_rate,kind from benefit_terms
    where subject=$1 and application=$2 and revoked=0 and starts<=$3`+(lock?' for update':''),[subject,application,now])).rows;
  let issued=0,current:Term|undefined;
  for(const t of terms){
    if(t.ends>now)current=t;
    let start=Number(t.starts);
    for(let i=0;i<t.months&&start<=now;i++){
      issued+=t.credits;
      start=calendarPeriodEnd(start,1,t.anchor_day);
    }
  }
  const debited=(await c.query<{spent:string}>(`select coalesce(sum(coalesce(actual,reserved)),0) spent from benefit_usage
    where subject=$1 and application=$2`,[subject,application])).rows[0]!.spent;
  const remaining=issued-Number(debited);
  if(!Number.isSafeInteger(remaining))throw new ConflictError('Review usage account');
  return {application,remaining,active:!!current,monthly:current?.credits??0,storageMiB:current?.storage_mib??0,storageRate:current?.storage_rate??0,
    through:current?Number(current.ends):null,kind:current?.kind??null};
}

type MeterInput={id:string;action:'reserve'|'settle';resource:'ai'|'compute'|'storage';units?:number;volumeMiB?:number;hours?:number};
export async function meter(db:Database,who:CommercialPrincipal,input:MeterInput,now=Date.now()){
  const {id,action,resource,units,volumeMiB,hours}=input;
  const storage=resource==='storage'&&action==='reserve';
  if(storage){
    if(units!==undefined||!Number.isSafeInteger(volumeMiB)||volumeMiB!<0||volumeMiB!>1073741824||
      !Number.isInteger(hours)||hours!<1||hours!>720)throw new BadRequestError('Invalid storage window');
  }else if(hours!==undefined||volumeMiB!==undefined||units===undefined||!Number.isSafeInteger(units)||units<0||
    units>100000000||action==='reserve'&&units===0)throw new BadRequestError('Invalid usage units');
  return db.withTransaction(async c=>{
    if(action==='reserve')await active(c,who);
    const existing=(await c.query('select * from benefit_usage where id=$1 for update',[id])).rows[0];
    if(existing&&(existing.application!==who.application||existing.subject!==who.subject||existing.resource!==resource))throw new ConflictError('Usage identity mismatch');
    if(action==='settle'){
      if(!existing||units===undefined||units>Number(existing.reserved)||existing.actual!==null&&units!==existing.actual)throw new ConflictError('Usage exceeds or conflicts with hold');
      if(existing.actual===null)await c.query('update benefit_usage set actual=$1,settled_ms=$2 where id=$3',[units,now,id]);
      return {id,state:'settled',units};
    }
    if(existing){
      if(storage?existing.volume_mib!==volumeMiB||existing.duration_hours!==hours:existing.reserved!==units)throw new ConflictError('Hold changed');
      return {id,state:'replay',units:Number(existing.reserved)};
    }
    const summary=await balance(c,who.subject,who.application,now,true);
    if(!summary.active)throw new ForbiddenError('No funded access');
    let hold=units;
    if(storage){
      // Aggregate high-water mark for this product and customer, never a single file size.
      const excess=Math.max(0,volumeMiB!-summary.storageMiB);
      if((excess>0&&!summary.storageRate)||now+hours!*3600000>summary.through!)throw new ForbiddenError('Storage window not funded');
      hold=Number((BigInt(excess)*BigInt(hours!)*BigInt(summary.storageRate)+737279n)/737280n);
    }
    if(hold===undefined||hold>100000000||summary.remaining<hold)throw new ForbiddenError('No funded access');
    await c.query('insert into benefit_usage(id,subject,application,resource,reserved,created_ms,volume_mib,duration_hours) values($1,$2,$3,$4,$5,$6,$7,$8)',[id,who.subject,who.application,resource,hold,now,volumeMiB??null,hours??null]);
    return {id,state:'reserved',units:hold};
  });
}

export function registerMeter(app:FastifyInstance,db:Database,credentials:(ServiceCredential&{hash:Buffer})[]){
  if(!credentials.length)return;
  app.post<{Body:MeterInput&{subject:string}}>('/v1/usage',{bodyLimit:1024,schema:{body:{
    type:'object',additionalProperties:false,required:['id','action','resource','subject'],properties:{
      id:{type:'string',format:'uuid'},action:{enum:['reserve','settle']},resource:{enum:['ai','compute','storage']},
      subject:{type:'string',pattern:'^[A-Za-z0-9_-]{1,191}$'},units:{type:'integer',minimum:0,maximum:100000000},
      volumeMiB:{type:'integer',minimum:0,maximum:1073741824},hours:{type:'integer',minimum:1,maximum:720}
    }
  }}},async(req,reply)=>{
    reply.header('Cache-Control','no-store');
    const token=req.headers.authorization;
    const caller=token?.startsWith('Bearer ')&&credentials.find(v=>timingSafeEqual(v.hash,createHash('sha256').update(token.slice(7)).digest()));
    if(!caller)return reply.code(401).send({error:'unauthorized'});
    try{return await meter(db,{application:caller.application,issuer:caller.issuer,subject:req.body.subject},req.body)}
    catch(err){return reply.code(err instanceof ForbiddenError?403:err instanceof BadRequestError?400:err instanceof ConflictError?409:503).send({error:'usage_unavailable'})}
  });
}
