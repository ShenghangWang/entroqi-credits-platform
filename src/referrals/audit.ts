import {randomUUID} from 'node:crypto';
import type {DatabaseClient} from '../db/pool.js';

export async function logBenefit(c:DatabaseClient,actor:string,action:string,target:string,reason:string,details:object){
  await c.query(`insert into staff_audit_events(event_id,occurred_at,actor_id,action,target_id,reason,details)
    values($1,$2,$3,$4,$5,$6,$7)`,[randomUUID(),Date.now(),actor,action,target,Array.from(reason).slice(0,300).join(''),details]);
}
