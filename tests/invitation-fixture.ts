import {createDecipheriv, randomBytes} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import { Secret, TOTP } from 'otpauth';
import {vi,expect} from 'vitest';
import type {FastifyInstance} from 'fastify';
import {parseStaffDocument} from '../src/back-office/staff-document.js';
import {stageStaffTotp} from '../src/back-office/staff-totp.js';

export async function codeGenerator(file: string, key: Buffer, operatorId: string) {
  const document = parseStaffDocument(await readFile(file, 'utf8'));
  const factor = document.totpFactors?.find(item => item.operatorId === operatorId);
  const bytes = Buffer.from(factor!.encryptedSeed, 'base64url');
  const decoder = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decoder.setAAD(Buffer.from(`credits-staff-totp-v1:${operatorId}`));
  decoder.setAuthTag(bytes.subarray(12, 28));
  const seed = Buffer.concat([decoder.update(bytes.subarray(28)), decoder.final()]);
  const generator = new TOTP({ digits: 6, period: 30, algorithm: 'SHA1', secret: Secret.fromHex(seed.toString('hex')) });
  return (timestamp: number) => generator.generate({ timestamp });
}

export const privateOrigin='http://127.0.0.1:3100';
export const publicOrigin='https://staff.example.invalid';
export async function setupInvitation(file:string, id:string) {
  const dir=dirname(file), keyFile=join(dir,'key'), key=randomBytes(32);
  await writeFile(keyFile,key.toString('base64url'),{mode:0o600});
  vi.stubEnv('CREDITS_STAFF_TOTP_KEY_FILE',keyFile);
  vi.stubEnv('CREDITS_STAFF_TOTP_ENROLLMENT_ORIGIN',privateOrigin);
  vi.stubEnv('CREDITS_CONSOLE_ORIGINS',privateOrigin+','+publicOrigin);
  vi.stubEnv('CREDITS_STAFF_INVITATION_ORIGIN',publicOrigin);
  vi.stubEnv('CREDITS_STAFF_CREATOR_ID',id);
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now());
  const advance=(steps=1)=>clock.mockReturnValue(Date.now()+30000*steps);
  await stageStaffTotp(file,key,id,join(dir,'founder.png'),'Private fixture enrollment');
  const code=async(username=id)=>(await codeGenerator(file,key,username))(Date.now());
  const submit=async(app:FastifyInstance,username:string,password:string,action='login',origin=action==='enroll'?privateOrigin:publicOrigin)=>
    app.inject({url:'/api/v1/auth/totp/'+action,method:'POST',headers:{origin},payload:{username,password,code:await code(username)}});
  const login=async(app:FastifyInstance,username:string,password:string)=>{
    advance();
    const result=await submit(app,username,password);
    expect(result.statusCode).toBe(200);
    return String(result.headers['set-cookie']).split(';')[0]!;
  };
  return {advance,key,code,submit,login};
}
