import { MembershipPublication, type PublicationDecision, type ReceiptFilter } from "../pricing/membership-publication.js";
import {setSafetyPeriod} from '../referrals/safety.js';
import {ReferralDecisions, clearance} from '../referrals/decisions.js';
import {WithdrawalRules} from '../referrals/withdrawals.js';
import {InstallmentReview} from '../referrals/installments.js';
import {Payouts} from '../referrals/payouts.js';
import { ReferralProgram } from '../referrals/program.js';
import {BundleRules,type BundleRule,type BundleReviewInput} from '../pricing/bundle-rules.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/pool.js';
import { canDraftMembership, type PlatformOperator } from './operators.js';
import { calculateCostScenario } from '../pricing/cost-calculator.js';
import { type DraftPrice } from '../pricing/catalog.js';
import { SubscriptionCatalog } from '../pricing/subscription-catalog.js';
import { MembershipDrafts, membershipEditor, previewMembership, type MembershipProposal, type SaveMembershipDraft } from '../pricing/membership-drafts.js';
import { companyApplications,COMPANY_ISSUER } from '../company/registry.js';
import { DomainError,ForbiddenError } from '../domain/errors.js';
interface Access {
  guard(request:FastifyRequest,reply:FastifyReply):Promise<unknown>;
  caller(request:FastifyRequest):PlatformOperator|undefined;
  sameOrigin(request:FastifyRequest):boolean;
  headers:Record<string,string>;
}
export function registerBackOfficePricing(app:FastifyInstance,db:Database,access:Access,staffRewardsEnabled:boolean,publicationEnabled=false, historyOnly=false){
  const catalog=new SubscriptionCatalog(db),base='/api/v1/platform/pricing';
  const guard=(permission:'read'|'write'|'publish')=>async(request:FastifyRequest,reply:FastifyReply)=>{
    await access.guard(request,reply);if(reply.sent)return;
    const operator=access.caller(request)!;
    if(!operator.pricingPermissions?.includes(permission))return reply.code(403).send({message:'当前账号没有此定价权限。'});
    if(request.method!=='GET'&&!access.sameOrigin(request))return reply.code(403).send({message:'来源校验失败。'});
    const product=(request.params as {productCode?:unknown})?.productCode ?? (request.body as {productCode?:unknown})?.productCode;
    if(product!==undefined && !companyApplications.some(row=>row.priceProductCode===product && operator.applications.includes(row.application)))return reply.code(403).send({message:'产品不在当前账号的管理范围内。'});
  };
  const legacyWrite = (permission:'write'|'publish') => async (request:FastifyRequest,reply:FastifyReply) => {
    await guard(permission)(request,reply);
    if (!reply.sent && historyOnly) return reply.code(403).send({ message: '历史方案仅供查询。请使用全站会员。' });
  };
  const execute=async(operation:()=>unknown,reply:FastifyReply)=>{
    reply.headers(access.headers);
    try{return {code:0,message:'ok',data:await operation()};}
    catch(error){if(error instanceof DomainError)return reply.code(({bad_request:400,forbidden:403,not_found:404,conflict:409} as Record<string,number>)[error.code]??400).send({code:error.code,message:error.message});
      return reply.code(503).send({message:'定价服务暂不可用，请稍后重试。'});}
  };
  if (staffRewardsEnabled) {
    const program=new ReferralProgram(db);
    const decisions=new ReferralDecisions(db);
    const owner=async(req:FastifyRequest,reply:FastifyReply)=>{
      await guard(req.method==='GET'?'read':'publish')(req,reply);if(reply.sent)return;
      const op=access.caller(req)!;
      if((op.role??'developer')!=='developer'||op.readOnlyReviewer||!op.pricingPermissions?.includes('write')||
        !companyApplications.every(a=>op.applications.includes(a.application)))return reply.code(403).send({message:'公司所有者权限不足。'});
    };
    const codeAdmin=async(req:FastifyRequest,reply:FastifyReply)=>{
      await access.guard(req,reply);if(reply.sent)return;
      const op=access.caller(req)!;
      if(!['developer','admin'].includes(op.role??'developer')||op.readOnlyReviewer||!companyApplications.every(a=>op.applications.includes(a.application))
        ||req.method!=='GET'&&!access.sameOrigin(req))return reply.code(403).send({message:'需要全产品管理权限。'});
    };
    const withdrawals=new WithdrawalRules(db), installments=new InstallmentReview(db);
    const root=base+'/referrals/withdrawals';
    const code={type:'string',pattern:'^[A-F0-9]{16}$'},reason={type:'string',minLength:5,maxLength:300};
    app.get<{Querystring:{code?:string;after?:string}}>(root,{preHandler:owner,schema:{querystring:{
      type:'object',additionalProperties:false,properties:{code,after:code}
    }}},(req,reply)=>execute(()=>withdrawals.list(req.query.code,req.query.after),reply));
    app.post<{Body:Parameters<WithdrawalRules['change']>[1]}>(root,{preHandler:owner,bodyLimit:2048,schema:{body:{
      type:'object',additionalProperties:false,required:['allowed','revision','reason','confirmed'],
      properties:{code,allowed:{type:'boolean'},revision:{type:'integer',minimum:0},reason,confirmed:{const:true}}
    }}},(req,reply)=>execute(()=>withdrawals.change(access.caller(req)!.id,req.body),reply));
    app.post<{Body:Parameters<WithdrawalRules['cancel']>[1]}>(root+'/cancel',{preHandler:owner,bodyLimit:2048,schema:{body:{
      type:'object',additionalProperties:false,required:['id','confirmed','reason'],
      properties:{id:{type:'string',format:'uuid'},reason,confirmed:{const:true}}
    }}},(req,reply)=>execute(()=>withdrawals.cancel(access.caller(req)!.id,req.body),reply));
    app.get(root+'/installments',{preHandler:owner},(_,reply)=>execute(()=>installments.list(),reply));
    app.post<{Body:Parameters<InstallmentReview['approve']>[1]}>(root+'/installments',{preHandler:owner,bodyLimit:1024,schema:{body:{
      type:'object',additionalProperties:false,required:['id','month','amountMinor','reference','confirmed'],
      properties:{id:{type:'string',format:'uuid'},month:{type:'integer',minimum:1,maximum:12},confirmed:{const:true},
        amountMinor:{type:'string',pattern:'^[1-9][0-9]{0,15}$'},reference:{type:'string',pattern:'^[A-Za-z0-9_-]{6,96}$'}}
    }}},(req,reply)=>execute(()=>installments.approve(access.caller(req)!.id,req.body),reply));
    const codes=base+'/referrals/codes';
    app.get<{Querystring:{code?:string;after?:string}}>(codes,{preHandler:codeAdmin,schema:{querystring:{type:'object',additionalProperties:false,
      properties:{code:{type:'string',pattern:'^[A-F0-9]{16}$'},after:{type:'string',pattern:'^[A-F0-9]{16}$'}}}}},
      (req,reply)=>execute(()=>decisions.list(req.query.code,req.query.after),reply));
    if (!historyOnly) {
    app.post<{Body:{code:string;reason:string;enabled:boolean;revision:number;version:number}}>(codes+'/review',{preHandler:codeAdmin,bodyLimit:2048,schema:{body:{
      type:'object',additionalProperties:false,required:['code','reason','enabled','revision','version'],
      properties:{code:{type:'string',pattern:'^[A-F0-9]{16}$'},reason:{type:'string',minLength:5,maxLength:300},enabled:{type:'boolean'},
        revision:{type:'integer',minimum:0},version:{type:'integer',minimum:0}}
    }}},(req,reply)=>execute(()=>decisions.preview(access.caller(req)!.id,{...req.body,kind:'code'}),reply));
    app.post<{Body:{id:string;confirmed:boolean}}>(codes+'/confirm',{preHandler:codeAdmin,bodyLimit:256,schema:{body:{
      type:'object',additionalProperties:false,required:['id','confirmed'],properties:{id:{type:'string',format:'uuid'},confirmed:{const:true}}
    }}},(req,reply)=>execute(()=>decisions.confirm(access.caller(req)!.id,req.body.id,'code'),reply));
    }
    app.get(base+'/referrals',{preHandler:owner},(_,reply)=>execute(()=>program.settings(),reply));
    app.post<{Body:Parameters<ReferralDecisions['preview']>[1]}>(base+'/referrals/review',{preHandler:owner,bodyLimit:2048,schema:{body:{
      type:'object',additionalProperties:false,required:['kind','reason'],properties:{
        kind:{enum:['members','unlink','personal']},version:{type:'integer',minimum:0},reason:{type:'string',minLength:5,maxLength:300},enabled:{type:'boolean'},
        revision:{type:'integer',minimum:0},code:{type:'string',pattern:'^[A-F0-9]{16}$'}}
    }}},(req,reply)=>historyOnly && req.body.kind!=='unlink'
      ? reply.code(403).send({message:'请在提现权限中调整。'})
      : execute(()=>decisions.preview(access.caller(req)!.id,req.body),reply));
    app.post<{Body:{id:string;confirmed:boolean}}>(base+'/referrals/confirm',{preHandler:owner,bodyLimit:256,schema:{body:{
      type:'object',additionalProperties:false,required:['id','confirmed'],properties:{id:{type:'string',format:'uuid'},confirmed:{const:true}}
    }}},(req,reply)=>execute(()=>decisions.confirm(access.caller(req)!.id,req.body.id,historyOnly?'unlink':'owner'),reply));
    app.post<{Body:Parameters<ReferralProgram['update']>[1]}>(base+'/referrals',{preHandler:owner,schema:{body:{
      type:'object',additionalProperties:false,required:['scope','bps','expectedRevision','idempotencyKey','reason','reviewed'],
      properties:{scope:{type:'string'},bps:{type:'integer',minimum:0,maximum:9900},expectedRevision:{type:'integer',minimum:0},
        idempotencyKey:{type:'string',format:'uuid'},reason:{type:'string',maxLength:400},reviewed:{const:true}}
    }}},(req,reply)=> historyOnly
      ? reply.code(403).send({message:'历史费率仅供查询。请在全站会员草稿中调整比例。'})
      : execute(()=>program.update(access.caller(req)!.id,req.body),reply));
    app.post<{Body:Parameters<typeof setSafetyPeriod>[2]}>(base+'/referrals/safety',{preHandler:owner,schema:{body:{
      type:'object',additionalProperties:false,required:['days','revision','reason','idempotencyKey','confirmed'],
      properties:{days:{type:'integer',minimum:7,maximum:365},revision:{type:'integer',minimum:0},reason:{type:'string',maxLength:300},idempotencyKey:{type:'string',format:'uuid'},confirmed:{const:true}}
    }}},(req,reply)=>execute(()=>setSafetyPeriod(db,access.caller(req)!.id,req.body),reply));
    app.post<{Body:Parameters<Payouts['clear']>[1]}>(base+'/referrals/clear',{preHandler:owner,schema:{body:{
      type:'object',additionalProperties:false,required:['id','payeeId','amountMinor','reference','confirmed'],
      properties:{id:{type:'string',format:'uuid'},payeeId:{type:'string',pattern:'^[1-9][0-9]{0,18}$'},amountMinor:{type:'string',pattern:'^[1-9][0-9]{0,23}$'},reference:{type:'string',maxLength:96},confirmed:{const:true}}
    }}},(req,reply)=>execute(()=>new Payouts(db).clear(access.caller(req)!.id,req.body),reply));
  }
  const membership = new MembershipDrafts(db);
  const membershipOwner = async (request: FastifyRequest, reply: FastifyReply) => {
    await guard(request.method === 'GET' ? 'read' : 'write')(request, reply);
    if (reply.sent) return;
    if (!canDraftMembership(access.caller(request)!)) return reply.code(403).send({ message: '需要全应用所有者定价权限。' });
  };
  app.get(base+'/membership', {preHandler: membershipOwner},
    (_, reply) => execute(() => membership.history(), reply));
  app.post<{Body: MembershipProposal}>(base+'/membership/preview', {preHandler: membershipOwner, bodyLimit: 32768},
    (request, reply) => execute(() => previewMembership(request.body, Date.now()), reply));
  app.post<{Body: SaveMembershipDraft}>(base+'/membership/versions', {preHandler: membershipOwner, bodyLimit: 36864},
    (request, reply) => execute(() => membership.save(access.caller(request)!.id, request.body), reply));
  const publication = new MembershipPublication(db);
  app.get<{Querystring:{page?:number}}>(base+'/membership/receipts', {preHandler:membershipOwner,
    schema:{querystring:{type:'object',additionalProperties:false,properties:{page:{type:'integer',minimum:1,maximum:1000000}}}}},
    (request,reply)=>execute(()=>publication.receipts(request.query.page ?? 1),reply));
  app.get(base+'/membership/summary', {preHandler:membershipOwner},
    (_,reply)=>execute(()=>publication.summary(),reply));
  // POST keeps order and customer identifiers out of URLs, navigation history and access logs.
  app.post<{Body:ReceiptFilter & {page:number}}>(base+'/membership/receipts/search', {
    preHandler:membershipOwner, bodyLimit:512, schema:{body:{type:"object",additionalProperties:false,
      required:["page"],properties:{page:{type:"integer",minimum:1,maximum:1000000},
        state:{enum:["all","active","scheduled","expired","stopped","pending","reviewed"]},
        search:{type:"string",maxLength:36}}}}
  },(request,reply)=>execute(()=>publication.receipts(request.body.page,request.body),reply));
  const mayPublish = (req:FastifyRequest) => publicationEnabled &&
    access.caller(req)?.pricingPermissions?.includes('publish') === true;
  app.get(base+'/membership/publication', {preHandler: membershipOwner}, (request,reply) =>
    execute(async () => ({...await publication.status(),canPublish:mayPublish(request)}),reply));
  app.post<{Body:PublicationDecision}>(base+'/membership/publication',
    {preHandler:membershipOwner,bodyLimit:4096}, (request,reply) => execute(() => {
      if (!mayPublish(request)) throw new ForbiddenError('全站会员发布权限未开启。');
      return publication.decide(access.caller(request)!.id,request.body);
    },reply));
  const bundles=new BundleRules(db);
  app.get(base+'/bundles',{preHandler:guard('read')},(request,reply)=>execute(async()=>({versions:await bundles.history(access.caller(request)!.applications)}),reply));
  app.post<{Body:{rule:BundleRule;expectedRevision:number;idempotencyKey:string}}>(base+'/bundles/versions',{bodyLimit:8192,preHandler:legacyWrite('write'),schema:{body:{type:'object',additionalProperties:false,required:['rule','expectedRevision','idempotencyKey'],properties:{rule:{type:'object',additionalProperties:false,required:['applications','intervalMonths','discountBps','available','label','evidenceNote','validUntil'],properties:{applications:{type:'array',minItems:2,maxItems:32,uniqueItems:true,items:{type:'string'}},intervalMonths:{type:'integer',enum:[1,3,12,24]},discountBps:{type:'integer',minimum:0,maximum:9900},available:{type:'boolean'},label:{type:'string',minLength:1,maxLength:160},evidenceNote:{type:'string',minLength:10,maxLength:2000},validUntil:{type:'integer',minimum:0}}},expectedRevision:{type:'integer',minimum:0},idempotencyKey:{type:'string',pattern:'^[a-f0-9-]{36}$'}}}}},(request,reply)=>execute(()=>bundles.save(access.caller(request)!.id,request.body.idempotencyKey,request.body.rule,request.body.expectedRevision,access.caller(request)!.applications),reply));
  app.post<{Body:BundleReviewInput}>(base+'/bundles/preview',{bodyLimit:4096,preHandler:guard('read'),schema:{body:{
    type:'object',additionalProperties:false,required:['applications','intervalMonths','discountBps','source'],
    properties:{applications:{type:'array',minItems:2,maxItems:32,uniqueItems:true,items:{type:'string'}},
      intervalMonths:{type:'integer',enum:[1,3,12,24]},discountBps:{type:'integer',minimum:0,maximum:9900},source:{enum:['latest','published']}}
  }}},(request,reply)=>execute(()=>bundles.preview(request.body,access.caller(request)!.applications),reply));
  app.post<{Body:{reviewFingerprint:string|null;versionId:string;expectedPublishedId:string|null;note:string;idempotencyKey:string}}>(base+'/bundles/publish',{preHandler:legacyWrite('publish'),schema:{body:{type:'object',additionalProperties:false,required:['reviewFingerprint','versionId','expectedPublishedId','note','idempotencyKey'],properties:{reviewFingerprint:{type:['string','null'],pattern:'^[a-f0-9]{64}$'},versionId:{type:'string'},expectedPublishedId:{type:['string','null']},note:{type:'string'},idempotencyKey:{type:'string'}}}}},(request,reply)=>execute(()=>bundles.publish(access.caller(request)!.id,request.body.idempotencyKey,request.body.versionId,request.body.expectedPublishedId,request.body.note,access.caller(request)!.applications,request.body.reviewFingerprint),reply));
  app.get(base+'/products', {preHandler:guard('read')}, (request,reply) => execute(async () => {
    const operator = access.caller(request)!;
    const canDraft = canDraftMembership(operator);
    const visible = companyApplications.filter(row => operator.applications.includes(row.application));
    return {
      products: await Promise.all(visible.map(async row => ({...row, ...await catalog.history(row.priceProductCode)}))),
      permissions: operator.pricingPermissions,
      canDraftMembership: canDraft, historyOnly,
      ...(canDraft ? {membershipEditor:{...membershipEditor,prepaid:{...membershipEditor.prepaid,
        commissionEnabled:historyOnly && !!clearance()}}} : {}),
    };
  }, reply));
  app.post(base+'/calculate',{bodyLimit:32768,preHandler:guard('read')},(request,reply)=>execute(()=>calculateCostScenario(request.body),reply));
  app.get<{Params:{productCode:string}}>(base+'/products/:productCode',{preHandler:guard('read')},(request,reply)=>execute(()=>catalog.history(request.params.productCode),reply));
  app.post<{Body:DraftPrice&{idempotencyKey:string}}>(base+'/versions',{
    bodyLimit:32768,preHandler:legacyWrite('write'),schema:{body:{type:'object',additionalProperties:false,
      required:['productCode','label','billingType','unit','price','expectedRevision','scenario','validUntil','evidenceNote','terms','idempotencyKey'],
      properties:{productCode:{type:'string'},label:{type:'string'},billingType:{enum:['subscription']},unit:{type:'string'},price:{type:'string'},expectedRevision:{type:'integer',minimum:0},scenario:{type:'object'},validUntil:{type:'integer',minimum:0},evidenceNote:{type:'string'},terms:{type:'object'},idempotencyKey:{type:'string'}}}},
  },(request,reply)=>execute(()=>{const{idempotencyKey,...input}=request.body;return catalog.createDraft(access.caller(request)!.id,idempotencyKey,input);},reply));
  app.post<{Params:{productCode:string};Body:{intervalMonths:number;priceVersionId:string;expectedPublishedId:string|null;note:string;idempotencyKey:string}}>(base+'/products/:productCode/publish',{
    preHandler:legacyWrite('publish'),schema:{body:{type:'object',additionalProperties:false,required:['intervalMonths','priceVersionId','expectedPublishedId','note','idempotencyKey'],properties:{intervalMonths:{type:'integer',enum:[1,3,12,24]},priceVersionId:{type:'string'},expectedPublishedId:{type:['string','null']},note:{type:'string'},idempotencyKey:{type:'string'}}}},
  },(request,reply)=>execute(()=>catalog.publish(access.caller(request)!.id,request.body.idempotencyKey,request.params.productCode,request.body.intervalMonths,request.body.priceVersionId,request.body.expectedPublishedId,request.body.note),reply));
  app.post<{Params:{productCode:string};Body:{intervalMonths:number;expectedPublishedId:string;expectedRevision:number;idempotencyKey:string}}>(base+'/products/:productCode/withdrawal-draft',{
    preHandler:legacyWrite('write'),schema:{body:{type:'object',additionalProperties:false,required:['intervalMonths','expectedPublishedId','expectedRevision','idempotencyKey'],properties:{intervalMonths:{type:'integer',enum:[1,3,12,24]},expectedPublishedId:{type:'string'},expectedRevision:{type:'integer',minimum:0},idempotencyKey:{type:'string'}}}},
  },(request,reply)=>execute(()=>catalog.withdrawalDraft(access.caller(request)!.id,request.body.idempotencyKey,request.params.productCode,request.body.intervalMonths,request.body.expectedPublishedId,request.body.expectedRevision),reply));
  app.get<{Querystring:{page?:number;pageSize?:number;application?:string}}>(base+'/contracts',{preHandler:guard('read'),schema:{querystring:{type:'object',additionalProperties:false,properties:{application:{type:'string',enum:['simulation','atlas-simulation','atlas-ai']},page:{type:'integer',minimum:1,maximum:1000000},pageSize:{type:'integer',minimum:1,maximum:100}}}}},(request,reply)=>execute(async()=>{
    const scope=access.caller(request)!.applications;if(request.query.application&&!scope.includes(request.query.application))throw new ForbiddenError('Application outside staff scope');const apps=request.query.application?[request.query.application]:scope,page=request.query.page??1,pageSize=request.query.pageSize??20,values=[COMPANY_ISSUER,...apps];
    const where=`s.issuer=$1 and s.application in (${apps.map((_,i)=>'$'+(i+2)).join(',')})`;
    const from=`from commercial_subscription_terms s join commercial_grants g on g.id=s.grant_id join customer_external_identities e on e.issuer=s.issuer and e.subject=s.subject join users u on u.id=e.user_id left join bundle_quote_items bi on bi.quote_id=g.quote_id where ${where}`;
    const rows=await db.query(`select s.grant_id grantId,s.application,s.subject,cast(e.user_id as char) customerId,coalesce(u.username,concat('客户 #',e.user_id)) customerName,s.interval_months intervalMonths,cast(s.amount_minor as char) amountMinor,s.currency,s.period_start periodStart,s.period_end periodEnd,s.price_version_id priceVersionId,g.status,JSON_UNQUOTE(JSON_EXTRACT(g.snapshot,'$.bundleQuoteId')) bundleQuoteId,cast(bi.list_amount_minor as char) listAmountMinor,cast(bi.discount_minor as char) discountMinor ${from} order by g.created_at desc,g.id limit ${pageSize} offset ${(page-1)*pageSize}`,values);
    const total=await db.query<{total:number}>(`select count(*) total ${from}`,values);return {rows:rows.rows,total:Number(total.rows[0]?.total??0),page,pageSize};
  },reply));

}
