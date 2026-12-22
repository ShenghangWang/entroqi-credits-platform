import type { FastifyInstance,FastifyRequest,FastifyReply } from 'fastify';
import type { Database } from '../db/pool.js';
import { DomainError } from '../domain/errors.js';
import { canDraftMembership, type PlatformOperator } from './operators.js';
import { type OperatorSource,StaffLoginThrottle } from './operator-source.js';
import { createOwner,type CreateOwnerInput } from './staff-administration.js';
import { flushStaffAudit,listAudit } from './audit-trail.js';
import type { StaffTotp } from './staff-totp.js';
interface Access {sessionFactor(request:FastifyRequest):string|undefined;guard(request:FastifyRequest,reply:FastifyReply):Promise<unknown>;caller(request:FastifyRequest):PlatformOperator|undefined;sameOrigin(request:FastifyRequest):boolean;headers:Record<string,string>}
export function registerAdministrationRoutes(app:FastifyInstance,db:Database,source:OperatorSource,access:Access,totp?:StaffTotp) {
 const base='/api/v1/platform/owner-administration',throttle=new StaffLoginThrottle();
 const guard=async(req:FastifyRequest,reply:FastifyReply)=>{await access.guard(req,reply);if(reply.sent)return;if((access.caller(req)!.role??'developer')!=='developer')return reply.code(403).send({message:'仅公司所有者可管理所有者账号及查看操作记录。'});if(req.method!=='GET'&&!access.sameOrigin(req))return reply.code(403).send({message:'来源校验失败。'});};
 const run=async(reply:FastifyReply,operation:()=>Promise<unknown>)=>{reply.headers(access.headers);try{return {code:0,message:'ok',data:await operation()};}catch(e){if(e instanceof DomainError)return reply.code(({bad_request:400,forbidden:403,conflict:409,limited:429} as Record<string,number>)[e.code]??400).send({message:e.message});return reply.code(503).send({message:'所有者管理或操作记录暂不可用，请稍后重试。'});}};
 app.get(base,{preHandler:guard},(req,reply)=>run(reply,async()=>{
  const doc = await source.readDocument();
  const canCreateOwner = Boolean(source.file && totp?.canInvite(access.caller(req)!));
  const owners = doc.operators.filter(op => (op.role ?? 'developer') === 'developer').map(op => {
    const pending = doc.totpFactors?.find(f => f.operatorId === op.id && f.invited);
    return { id: op.id, displayName: op.displayName ?? '公司所有者', applications: op.applications,
      pricingPermissions: op.pricingPermissions ?? [], pendingUntil: pending?.enrollmentExpiresAt ?? null };
  });
  const unclaimed = canCreateOwner ? doc.operators.filter(op => op.readOnlyReviewer && !doc.totpFactors?.some(f => f.operatorId === op.id))
    .map(op => ({ id: op.id, displayName: op.displayName ?? op.id })) : [];
  return { managed: source.managed, canCreateOwner, owners, unclaimed,
    ...(totp?.identity?{companyOwners:true,linked:!!access.caller(req)!.ownerLogin}:{}) };
 }));
 const creatorGuard = async (req:FastifyRequest, reply:FastifyReply) => {
  await guard(req,reply);
  if (reply.sent) return;
  if (!source.file || !totp?.canInvite(access.caller(req)!) || (totp.identity && !access.caller(req)!.ownerLogin) || !access.sessionFactor(req)) {
    return reply.code(403).send({ message: '无权创建所有者。' });
  }
  if (!throttle.take(access.caller(req)!.id)) return reply.header('Retry-After','60').code(429).send({message:'尝试过于频繁，请稍后重试。'});
 };
 app.post<{ Body: CreateOwnerInput }>(base+'/owners', { onRequest:creatorGuard, bodyLimit:4096, schema:{body:{
  type:'object', additionalProperties:false,
  required:['idempotencyKey','username','displayName','currentCredential','code','reason','mode','confirmed'],
  properties:{
   idempotencyKey:{type:'string',pattern:'^[a-f0-9-]{36}$'}, username:{type:'string',pattern:'^[A-Za-z0-9_-]{3,64}$'},
   email:{type:'string',maxLength:254},initialPassword:{type:'string',minLength:14,maxLength:128},
   displayName:{type:'string',minLength:1,maxLength:80}, currentCredential:{type:'string',maxLength:128},
   code:{type:'string',pattern:'^[0-9]{6}$'}, reason:{type:'string',minLength:8,maxLength:300},
   mode:{enum:['create','replace-reviewer','reissue']}, confirmed:{const:true}
  }}}},(req,reply)=>run(reply,async()=>{
  const result=await createOwner(source.file!,access.caller(req)!,req.body,{totp:totp!,factor:access.sessionFactor(req)!},source.reservedTokens??[]);
  // The committed authority document already holds durable audit evidence. DB export retries on next read/timer.
  try{await flushStaffAudit(source.file,db);}catch{app.log.warn('Staff audit export pending; authoritative outbox retained');}
  return result;
 }));
 app.get<{Querystring:{page?:number;pageSize?:number;actorId?:string}}>(base+'/audit',{preHandler:guard,schema:{querystring:{type:'object',additionalProperties:false,properties:{page:{type:'integer',minimum:1,maximum:1000000},pageSize:{type:'integer',minimum:1,maximum:100},actorId:{type:'string',pattern:'^[A-Za-z0-9_-]{1,64}$'}}}}},(req,reply)=>run(reply,async()=>{await flushStaffAudit(source.file,db);return listAudit(db,access.caller(req)!.applications,req.query.page??1,req.query.pageSize??20,req.query.actorId,canDraftMembership(access.caller(req)!));}));
 let running:Promise<void>|undefined;const timer=source.file?setInterval(()=>{if(!running)running=flushStaffAudit(source.file,db).catch(()=>{app.log.warn('Staff audit outbox needs operator attention');}).finally(()=>{running=undefined;});},5000):undefined;timer?.unref();app.addHook('onClose',async()=>{if(timer)clearInterval(timer);await running;});
}
