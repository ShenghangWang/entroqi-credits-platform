import {randomUUID} from 'node:crypto';
import type {Database,DatabaseClient} from '../db/pool.js';
import {BadRequestError,ConflictError,ForbiddenError} from '../domain/errors.js';
import {decode} from '../pricing/bundle-rules.js';
import {policyWrite} from './policy-write.js';
import {logBenefit} from './audit.js';

type Decision={reason:string}&(
  {kind:'members';enabled:boolean;revision:number}|
  {kind:'code';code:string;enabled:boolean;revision:number;version:number}|
  {kind:'personal';code:string;enabled:boolean;version:number}|
  {kind:'unlink';code:string}
);
type Review=Decision&{source?:string;before?:number;clearance?:string};

// Deployment must reference the recorded review of the applicable program.
// A dashboard action by itself cannot clear the release gate.
export function clearance(){
  const ref=process.env.CREDITS_MEMBER_COMMISSION_REVIEW??'';
  return /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/.test(ref)?ref:'';
}
export async function memberPolicy(c:DatabaseClient){
  const p=(await c.query<{revision:number;bps:number;clearance:string|null}>(`select revision,bps,clearance from referral_policies
    where scope_key='members' order by revision desc limit 1 for share`)).rows[0];
  const reviewed=!!clearance();
  const configured=!!p?.bps;
  return {revision:p?.revision??0,configured,enabled:configured&&reviewed&&p?.clearance===clearance(),reviewed};
}

type Personal={personal_revision:number;personal_clearance:string|null;member_clearance:string|null};
function ownStatus(row:Personal){
  const ref=row.personal_revision?row.personal_clearance:row.member_clearance;
  return {ownEnabled:!!ref&&ref===clearance(),ownConfigured:!!ref,ownVersion:row.personal_revision};
}
type CodePolicy=Personal&{code:string;invite_epoch:number|null;invite_enabled:number;invite_revision:number;invite_clearance:string|null};
function effective(master:Awaited<ReturnType<typeof memberPolicy>>,row:CodePolicy){
  const custom=row.invite_epoch===master.revision;
  const enabled=custom?!!row.invite_enabled&&master.reviewed&&row.invite_clearance===clearance():master.enabled;
  return {...ownStatus(row),enabled,custom,version:row.invite_revision,code:row.code};
}

// Resolve policy once at the trusted signup instant, including outbox replays.
// Master resets invalidate only overrides for signups from that instant on.
type SwitchRow={revision:number;bps:number;clearance:string|null};
export async function atRegistration(c:DatabaseClient,code:string,at:number){
  const master=(await c.query<SwitchRow>(`select revision,bps,clearance from referral_policies
    where scope_key='members' and effective_ms<=$1 order by revision desc limit 1 for share`,[at])).rows[0];
  const epoch=master?.revision??0;
  const override=(await c.query<SwitchRow>(`select revision,bps,clearance from referral_policies
    where scope_key=$1 and master_revision=$2 and effective_ms<=$3 order by revision desc limit 1 for share`,
    ['code-'+code,epoch,at])).rows[0];
  const row=override??master;
  return {epoch,version:override?.revision??0,approval:row?.bps&&row.clearance?row.clearance:null};
}
export async function eligibility(c:DatabaseClient,subject:string){
  const row=(await c.query<Personal&{member_epoch:number;member_version:number;source_code:string|null}>(`select
    member_epoch,member_version,source_code,member_clearance,personal_revision,personal_clearance from referral_members where subject=$1 and closed=0 for share`,[subject])).rows[0];
  return {revision:row?.member_epoch??0,source:row?.source_code??null,version:row?.member_version??0,
    personalRevision:row?.personal_revision??0,enabled:row?ownStatus(row).ownEnabled:false};
}
async function inspect(c:DatabaseClient,input:Decision,editing=false):Promise<Review>{
  if(typeof input.reason!=='string'||input.reason.trim().length<5||input.reason.length>300)throw new BadRequestError('请记录操作依据。');
  const reason=input.reason.trim();
  if(input.kind==='members'||input.kind==='code'){
    const current=await memberPolicy(c);
    if(input.enabled&&!current.reviewed)throw new ForbiddenError('尚未完成法务和税务审核。');
    if(typeof input.enabled!=='boolean'||input.revision!==current.revision)throw new ConflictError('请刷新并核对版本。');
    const base={reason,enabled:input.enabled,revision:current.revision,clearance:input.enabled?clearance():''};
    if(input.kind==='members')return {...base,kind:'members',before:Number(current.configured)};
    if(!/^[0-9A-F]{16}$/.test(input.code))throw new BadRequestError('请核对推荐码。');
    const row=(await c.query<CodePolicy>(`select code,invite_epoch,invite_enabled,invite_revision,invite_clearance,personal_revision,personal_clearance,member_clearance
      from referral_members where code=$1 and closed=0 `+(editing?'for update':'for share'),[input.code])).rows[0];
    if(!row||input.version!==row.invite_revision||effective(current,row).enabled===input.enabled)
      throw new ConflictError('该推荐码的设置已变化。');
    return {...base,kind:'code',code:row.code,version:row.invite_revision,before:Number(!input.enabled)};
  }
  if(input.kind==='personal'){
    if(!/^[0-9A-F]{16}$/.test(input.code)||typeof input.enabled!=='boolean')throw new BadRequestError('请核对用户和个人设置。');
    if(input.enabled&&!clearance())throw new ForbiddenError('尚未完成法务和税务审核。');
    const row=(await c.query<Personal>(`select personal_revision,personal_clearance,member_clearance from referral_members
      where code=$1 and closed=0 `+(editing?'for update':'for share'),[input.code])).rows[0];
    if(!row||row.personal_revision!==input.version||ownStatus(row).ownConfigured===input.enabled)
      throw new ConflictError('个人设置已变化，请刷新。');
    return {kind:'personal',reason,code:input.code,version:input.version,enabled:input.enabled,
      before:Number(ownStatus(row).ownConfigured),clearance:input.enabled?clearance():''};
  }
  if(input.kind!=='unlink'||!/^[0-9A-F]{16}$/.test(input.code))throw new BadRequestError('请输入被推荐人的推荐码。');
  const row=(await c.query<{source_code:string|null}>(`select source_code from referral_members where code=$1
    and detached_ms is null and closed=0 `+(editing?'for update':'for share'),[input.code])).rows[0];
  if(!row?.source_code)throw new ConflictError('没有可解除的直接推荐关系。');
  return {kind:'unlink',code:input.code,source:row.source_code,reason};
}
export class ReferralDecisions {
  constructor(private db:Database, private now=Date.now){}
  async list(code?:string,after=''){
    return this.db.withTransaction(async c=>{
      const master=await memberPolicy(c);
      const rows=(await c.query<CodePolicy>(`select m.code,m.invite_epoch,m.invite_enabled,m.invite_revision,m.invite_clearance,m.personal_revision,m.personal_clearance,m.member_clearance
        from referral_members m where m.closed=0 and m.code`+(code?'=':'>')+'$1 order by m.code limit 21 for share',[code||after])).rows;
      return {master,rows:rows.slice(0,20).map(row=>effective(master,row)),more:rows.length>20};
    });
  }
  async preview(actor:string,input:Decision){
    return this.db.withTransaction(async c=>{
      const review=await inspect(c,input);
      const id=randomUUID(),expires=this.now()+300000;
      await c.query('insert into referral_reviews(id,actor,decision,expires_ms) values($1,$2,$3,$4)',[id,actor,review,expires]);
      const safe={...review};delete safe.clearance;
      return {id,expires,...safe};
    });
  }
  async confirm(actor:string,id:string,scope:'owner'|'code'|'unlink'='owner'){
    return policyWrite(this.db,async c=>{
      const record=(await c.query<{decision:Review|string;expires_ms:number;confirmed_ms:number|null}>(`select decision,expires_ms,confirmed_ms
        from referral_reviews where id=$1 and actor=$2 for update`,[id,actor])).rows[0];
      if(!record)throw new ForbiddenError('请由原操作人重新核对。');
      const prior=decode<Review>(record.decision);
      if((prior.kind==='code')!==(scope==='code') || scope==='unlink' && prior.kind!=='unlink')throw new ForbiddenError('请核对操作权限。');
      if(record.confirmed_ms!==null)return {id};
      const current=await inspect(c,prior,true),now=this.now();
      if(now>=Number(record.expires_ms)||prior.clearance!==current.clearance||prior.source!==current.source||prior.before!==current.before)
        throw new ConflictError('核对已过期或条件已变化，请重新核对。');
      if(current.kind==='members'){
        await c.query(`insert into referral_policies(scope_key,revision,bps,actor,reason,effective_ms,clearance)
          values('members',$1,$2,$3,$4,$5,$6)`,[current.revision+1,Number(current.enabled),actor,current.reason,now,current.clearance??null]);
        await logBenefit(c,actor,'commission.members',id,current.reason,{before:current.before,after:current.enabled,revision:current.revision+1,reset:true});
      }else if(current.kind==='personal'){
        await c.query(`update referral_members set personal_revision=personal_revision+1,personal_clearance=$1
          where code=$2`,[current.enabled?current.clearance:null,current.code]);
        await logBenefit(c,actor,'commission.personal',id,current.reason,{code:current.code,before:current.before,enabled:current.enabled,version:current.version+1});
      }else if(current.kind==='code'){
        await c.query(`insert into referral_policies(scope_key,revision,bps,actor,reason,effective_ms,clearance,master_revision)
          values($1,$2,$3,$4,$5,$6,$7,$8)`,['code-'+current.code,current.version+1,Number(current.enabled),actor,current.reason,now,current.clearance??null,current.revision]);
        await c.query(`update referral_members set invite_epoch=$1,invite_enabled=$2,invite_revision=invite_revision+1,
          invite_clearance=$3 where code=$4`,[current.revision,current.enabled,current.clearance??null,current.code]);
        await logBenefit(c,actor,'commission.invitees',id,current.reason,{code:current.code,enabled:current.enabled,revision:current.revision,version:current.version+1});
      }else{
        await c.query('update referral_members set detached_ms=$1 where code=$2 and detached_ms is null',[now,current.code]);
        await logBenefit(c,actor,'referral.unlinked',id,current.reason,{code:current.code,source:current.source});
      }
      await c.query('update referral_reviews set confirmed_ms=$1 where id=$2',[now,id]);
      return {id};
    });
  }
}
