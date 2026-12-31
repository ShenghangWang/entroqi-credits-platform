import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/pool.js';
import { DomainError } from '../domain/errors.js';
import { ReferralProgram, type Registration } from './program.js';

import {Payouts} from './payouts.js';
export function registerReferrals(app:FastifyInstance,db:Database,keys:Buffer[],prepaid=false,published=false){
  if(!keys.length)return;
  const program=new ReferralProgram(db,Date.now,prepaid,published);
  app.post<{Body:Registration&{requestId?:string;claimCode?:string;includeInvitation?:boolean}}>('/v1/referrals',{
    bodyLimit:1024,
    onRequest:async(req,reply)=>{
      reply.header('Cache-Control','no-store');
      const header=req.headers.authorization;
      if(!header?.startsWith('Bearer ')||!keys.some(key=>timingSafeEqual(key,createHash('sha256').update(header.slice(7)).digest())))
        return reply.code(401).send({error:'unauthorized'});
    },
    schema:{body:{type:'object',additionalProperties:false,required:['subject','code','source','joinedAt'],properties:{
      subject:{type:'string',pattern:'^[A-Za-z0-9_-]{1,191}$'},code:{type:'string',pattern:'^[0-9A-F]{16}$'},
      includeInvitation:{type:'boolean'},claimCode:{type:'string',pattern:'^[0-9A-F]{16}$'},
      source:{anyOf:[{type:'null'},{type:'string',pattern:'^[0-9A-F]{16}$'}]},requestId:{type:'string',format:'uuid'},joinedAt:{type:'integer',minimum:1}
    }}}
  },async(req,reply)=>{
    try {
      const {subject,claimCode,source,requestId,includeInvitation}=req.body;
      if (claimCode!==undefined && (!includeInvitation || source!==null || requestId!==undefined)) {
        return reply.code(400).send({error:'invalid_invitation_request'});
      }
      if (prepaid && !published && requestId) return reply.code(403).send({error:'no_rehearsal_payout'});
      await program.register(req.body);
      if(claimCode!==undefined)await program.claim(subject,claimCode);
      if(req.body.requestId)await new Payouts(db).request(req.body.subject,req.body.requestId);
      return await program.profile(subject,includeInvitation);
    }catch(error){
      return reply.code(error instanceof DomainError?409:503).send({error:'referral_unavailable'});
    }
  });
}
