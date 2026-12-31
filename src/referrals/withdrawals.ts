import { randomUUID } from "node:crypto";
import type { Database, DatabaseClient } from "../db/pool.js";
import { BadRequestError, ConflictError, ForbiddenError } from "../domain/errors.js";
import { decode } from "../pricing/bundle-rules.js";
import { COMPANY_ISSUER } from "../company/registry.js";
import { clearance } from "./decisions.js";
import { policyWrite } from "./policy-write.js";
import { logBenefit } from "./audit.js";

type Rule = { allowed:boolean; approval:string };
type Change = { code?:string; allowed:boolean; revision:number; reason:string; confirmed:true };
const key = (code?:string)=> code ? "withdraw-"+code : "withdraw-global";
const invalid = ()=>new ConflictError("提现设置已变化，请重新核对。");

async function rule(c:DatabaseClient,code?:string,write=false) {
  const row=(await c.query<{revision:number;payload:string|Rule}>(`select revision,payload from benefit_controls
    where scope_key=$1 order by revision desc limit 1 `+(write?"for update":"for share"),[key(code)])).rows[0];
  const stored=row ? decode<Rule>(row.payload) : null;
  const configured=stored ? stored.allowed===true : !!code;
  // Absence of the company rule always denies withdrawal. A change of
  // documented approval invalidates the old global authorization.
  return {revision:row?.revision??0,configured,
    allowed:configured && (!!code || !!clearance() && stored?.approval===clearance())};
}

export async function withdrawalAllowed(c:DatabaseClient,code:string) {
  return (await rule(c)).allowed && (await rule(c,code)).allowed;
}
export async function requireWithdrawal(c:DatabaseClient,payee:string) {
  const row=(await c.query<{code:string}>(`select m.code from referral_members m
    join customer_external_identities e on e.subject=m.subject and e.issuer=$1
    where e.user_id=$2 and m.closed=0 for share`,[COMPANY_ISSUER,payee])).rows[0];
  if (!row || !await withdrawalAllowed(c,row.code)) throw new ForbiddenError("当前余额仅可站内抵扣。");
}

export class WithdrawalRules {
  constructor(private db:Database) {}
  list(code?:string,after=""){
    return this.db.withTransaction(async c=>{
      const global=await rule(c);
      const codes=await c.query<{code:string}>("select code from referral_members where closed=0 and code"+
        (code?"=":">")+"$1 order by code limit 21",[code||after]);
      const rows=[];
      for(const m of codes.rows.slice(0,20)) rows.push({code:m.code,...await rule(c,m.code)});
      return {global,reviewed:!!clearance(),rows,more:codes.rows.length>20};
    });
  }
  change(actor:string,input:Change){
    const {code,revision,allowed,reason,confirmed}=input;
    if(confirmed!==true || typeof allowed!=="boolean" || !Number.isSafeInteger(revision) || revision<0 ||
        typeof reason!=="string" || reason.trim().length<5 || reason.length>300 ||
        code!==undefined && !/^[0-9A-F]{16}$/.test(code)) throw new BadRequestError("请核对提现设置和变更依据。");
    return policyWrite(this.db,async c=>{
      if(code && !(await c.query("select code from referral_members where code=$1 and closed=0 for share",[code])).rows.length)
        throw invalid();
      const prior=await rule(c,code,true);
      if(revision!==prior.revision || allowed===prior.configured)throw invalid();
      if(!code && allowed && !clearance())throw new ForbiddenError("须先登记法务、税务与结算审核。");
      const payload:Rule={allowed,approval:allowed && !code?clearance():""};
      await c.query(`insert into benefit_controls(scope_key,revision,payload,actor,reason,recorded_ms)
          values($1,$2,$3,$4,$5,$6)`,[key(code),revision+1,payload,actor,reason.trim(),Date.now()]);
      await logBenefit(c,actor,"commission.withdrawal_rule",key(code),reason,
        {from:prior.configured,to:allowed,revision:revision+1});
      return {allowed,revision:revision+1};
    });
  }
  async cancel(actor:string,input:{id:string;confirmed:true;reason:string}){
    if(input.confirmed!==true || input.reason.trim().length<5) throw invalid();
    return policyWrite(this.db,async c=>{
      const result=await c.query(`update commission_requests set state='void',actor=$1,resolved_ms=$2
        where id=$3 and state='requested' and reference_id is null`,[actor,Date.now(),input.id]);
      if(result.affectedRows!==1)throw invalid();
      await logBenefit(c,actor,"commission.withdrawal_void",input.id,input.reason,{event:randomUUID()});
      return {id:input.id};
    });
  }
}
