import { registrationFilter, type RegistrationReader } from './registrations.js';
import {ownerEmail, matchesInvitation, matchesOwner} from './company-owner.js';
import {Benefits} from '../referrals/benefits.js';
import {DomainError} from '../domain/errors.js';
import {backOfficeFeatures} from './capabilities.js';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import {loadConsoleAssets,type ConsoleAssets} from './console-assets.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Database } from '../db/pool.js';
import type { PlatformOperator } from '../company/routes.js';
import { BackOfficeData, operatorUser, roleOf } from './data.js';
import { registerOwnerRecoveryRoutes } from './owner-recovery-routes.js';
import { registerBackOfficePricing } from './pricing-routes.js';
import { registerAdministrationRoutes } from './administration-routes.js';
import { operatorFingerprint, StaffLoginThrottle, type OperatorSource } from './operator-source.js';
import { enrolledStaffFactor, isStaffOrigin, type StaffTotp } from './staff-totp.js';

declare module 'fastify' {
  interface FastifyContextConfig { rateLimit?: StaffLoginThrottle }
}

const hash = (text: string) => createHash('sha256').update(text).digest();
type LoginRequest = FastifyRequest<{ Body: { username?: string; password?: string; code?: string; initialPassword?: string } }>;
const reviewerReads = new Set([
  '/api/v1/auth/me',
  '/api/v1/credits/admin/overview',
  '/api/v1/platform/dashboard',
  '/api/v1/platform/transactions',
  '/api/v1/platform/pricing/products',
  '/api/v1/platform/pricing/products/:productCode',
  '/api/v1/platform/pricing/contracts',
]);

function reviewerCanUse(request: FastifyRequest) {
  const url = request.routeOptions.url ?? '';
  return request.method === 'GET' && reviewerReads.has(url) || request.method === 'POST' &&
    (url === '/api/v1/auth/logout' || url === '/api/v1/platform/customers' || url === '/api/v1/platform/pricing/calculate');
}

function sameOperatorToken(value: string, token: string) {
  const bytes = Buffer.from(value);
  const expected = Buffer.from(token);
  return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}

function staffLoginIp(request: FastifyRequest) {
  const forwarded = request.headers['x-entroqi-staff-client-ip'];
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip) && typeof forwarded === 'string' && isIP(forwarded)
    ? forwarded : request.ip;
}

export async function registerBackOfficeRoutes(app: FastifyInstance, db: Database, source: OperatorSource, totp?: StaffTotp, staffRewardsEnabled = true, registrations?: RegistrationReader, catalog: {publication: boolean; historyOnly: boolean} = {publication:false, historyOnly:false}) {
  const data = new BackOfficeData(db);
  const verified = new WeakMap<FastifyRequest, PlatformOperator>();
  const sessionFactors = new WeakMap<FastifyRequest, string>();
  const features = (op: PlatformOperator) => ({ ...backOfficeFeatures(), companyCustomers: Boolean(totp && registrations), staffRewardsEnabled, canCreateOwner: Boolean(source.managed && totp?.canInvite(op) && (!totp.identity || op.ownerLogin)) });
  const snapshots = new WeakMap<FastifyRequest, PlatformOperator[]>();
  const throttle = new StaffLoginThrottle();
  const caller = (request: FastifyRequest) => verified.get(request);
  const sessions = new Map<string, { operator: PlatformOperator; expiresAt: number; factor: string | undefined }>();
  const sessionDuration = 30 * 60 * 1000;
  const cookieName = totp ? '__Host-entroqi_credits_staff' : 'entroqi_credits_staff';
  const sessionCookie = (request: FastifyRequest) => request.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
  const directory = process.env.CREDITS_CONSOLE_DIRECTORY ? resolve(process.env.CREDITS_CONSOLE_DIRECTORY) : '';
  let consoleAssets:ConsoleAssets|undefined;
  // Await construction directly, before registering any request handlers.
  if(directory)try{consoleAssets=await loadConsoleAssets(directory);}catch{consoleAssets=undefined;}
  const common = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" };
  const wrap = (value: unknown) => ({ code: 0, message: 'ok', data: value, requestId: randomBytes(8).toString('hex') });
  const authenticate = async (request: FastifyRequest) => {
    const cookie = sessionCookie(request);
    if (!cookie || !/^[A-Za-z0-9_-]{43}$/.test(cookie)) return undefined;
    const key = hash(cookie).toString('hex'), session = sessions.get(key);
    if (!session || session.expiresAt <= Date.now()) { sessions.delete(key); return undefined; }
    const document = await source.readDocument();
    const current = document.operators;
    snapshots.set(request, current);
    const operator = current.find(item => item.id === session.operator.id && operatorFingerprint(item) === operatorFingerprint(session.operator));
    if (!operator || !['developer','admin'].includes(roleOf(operator)) ||
        totp && (!session.factor || enrolledStaffFactor(document, operator.id) !== session.factor)) { sessions.delete(key); return undefined; }
    if (session.factor) sessionFactors.set(request, session.factor);
    verified.set(request, operator); return operator;
  };
  const trustedOrigins = new Set((process.env.CREDITS_CONSOLE_ORIGINS ?? 'http://127.0.0.1:3100,http://localhost:3100').split(',').map(value => value.trim()));
  if (totp && ([...trustedOrigins].some(origin => !isStaffOrigin(origin)) || totp.enrollmentOrigin && !trustedOrigins.has(totp.enrollmentOrigin))) throw new Error('Staff TOTP requires exact HTTPS origins and an explicitly trusted loopback enrollment origin');
  if (totp?.invitationOrigin && !trustedOrigins.has(totp.invitationOrigin)) throw new Error('Invite activation requires a trusted staff origin');
  const sameOrigin = (request: FastifyRequest) => typeof request.headers.origin === 'string' && trustedOrigins.has(request.headers.origin);
  const guard = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.headers(common);
    try {
      const operator = await authenticate(request);
      if (!operator) return reply.code(401).send({ code: 'LOGIN_REQUIRED', message: '请先登录积分后台。' });
      if (operator.readOnlyReviewer && !reviewerCanUse(request)) return reply.code(403).send({ code: 'REVIEW_SCOPE_REQUIRED', message: '此操作不在只读审核范围内。' });
    }
    catch { sessions.clear(); return reply.code(503).send({ code: 'STAFF_CREDENTIALS_UNAVAILABLE', message: '后台凭证暂不可用，请联系授权运维。' }); }
  };
  const scopedStaff = (request: FastifyRequest) => {
    const applications = caller(request)!.applications;
    const staff = snapshots.get(request)!;
    return totp ? staff.filter(operator => operator.applications.every(application => applications.includes(application))) : staff;
  };
  const execute = async (operation: () => unknown, reply: FastifyReply) => {
    try { return wrap(await operation()); }
    catch { return reply.code(503).send({ code: 'BACK_OFFICE_UNAVAILABLE', message: '公司后台数据暂不可用，请重试。' }); }
  };
  const shell = async (_request: FastifyRequest, reply: FastifyReply) => {
    reply.headers(common);
    if (!consoleAssets) return reply.code(503).send({ error: 'Build and configure the reused full Credits console' });
    return reply.type('text/html; charset=utf-8').send(consoleAssets.html);
  };
  app.get('/', (_request, reply) => reply.redirect('/back-office'));
  app.get('/v1/platform', (_request, reply) => reply.redirect('/back-office'));
  app.get('/back-office/owners',shell); app.get('/back-office', shell); app.get('/back-office/pricing', shell);
  app.get('/v1/pricing',(_request,reply)=>reply.redirect('/back-office/pricing'));  app.get('/back-office/login', shell); app.get('/back-office/recovery', shell);
  app.get<{ Params: { file: string } }>('/console/assets/:file', async (request, reply) => {
    const content=consoleAssets?.files.get(request.params.file);if(!content)return reply.code(404).send();
    return reply.headers(common).type(request.params.file.endsWith('.js') ? 'application/javascript' : request.params.file.endsWith('.css') ? 'text/css' : 'application/octet-stream').send(content);
  });
  const loginAdmission = (enrollment: boolean | 'invitation' = false) => async (request: LoginRequest, reply: FastifyReply) => {
    reply.headers(common);
    if (!sameOrigin(request) || enrollment && request.headers.origin !== (enrollment === 'invitation' ? totp?.invitationOrigin : totp?.enrollmentOrigin)) return reply.code(403).send({ code: 'ORIGIN_REQUIRED', message: '请从授权的公司后台页面继续。' });
    // Share the same bounded IP budget across all credential entry points.
    const policy = request.routeOptions.config;
    if (policy.rateLimit !== throttle) {
      return reply.code(503).send({ code: 'STAFF_CREDENTIALS_UNAVAILABLE', message: '登录服务暂不可用。' });
    }
    if (!policy.rateLimit.take(totp && enrollment !== true ? staffLoginIp(request) : request.ip)) return reply.header('Retry-After', '60').code(429).send({ code: 'TOO_MANY_ATTEMPTS', message: '尝试过于频繁，请稍后重试。' });
  };
  const login = (enrollment: boolean | 'invitation' = false) => async (request: LoginRequest, reply: FastifyReply) => {
    const { username, password, code } = request.body ?? {};
    const denied = () => reply.code(401).send({ message: totp ? '操作员账号、凭证或动态验证码无效。' : '操作员账号或凭证无效。' });
    if (typeof username!=='string'||typeof password!=='string'||!password||password.length>128)return denied();
    const identity=totp?.identity, email=ownerEmail(username);
    const initial=request.body?.initialPassword;
    if (!(identity && email) && (!/^[A-Za-z0-9_-]{1,64}$/.test(username)||!/^[A-Za-z0-9_-]{43,128}$/.test(password)))return denied();
    let operators: PlatformOperator[];
    try { operators = await source.read(); } catch { sessions.clear(); return reply.code(503).send({ code: 'STAFF_CREDENTIALS_UNAVAILABLE', message: '后台凭证暂不可用，请联系授权运维。' }); }
    const operator = identity && email ? operators.find(op=>op.ownerLogin?.email===email ||
        !op.ownerLogin && totp?.canInvite(op) && identity.creatorEmail===email) :
      operators.find(item => !item.ownerLogin && sameOperatorToken(password,item.token) && item.id === username);
    if(identity && enrollment==='invitation' && !email)return denied();
    if (!operator || !['developer','admin'].includes(roleOf(operator)) || operator.readOnlyReviewer && !totp) return denied();
    for (const [key, session] of sessions) if (session.expiresAt <= Date.now()) sessions.delete(key);
    if (!enrollment && sessions.size >= 100) return reply.code(429).send({ message: '后台会话已达上限，请稍后重试。' });
    let factor: string | undefined;
    if (totp) {
      try {
        let binding:{email:string;subjectHash:string}|undefined;
        if(identity && email) {
          if(roleOf(operator)!=='developer'||typeof code!=='string'||!/^\d{6}$/.test(code)||
            operators.some(op=>op.token===password) || (source.reservedTokens??[]).includes(password))return denied();
          const link=operator.ownerLogin;
          if(link && 'subjectHash' in link && (enrollment==='invitation'||initial!==undefined))return denied();
          if(!link || 'invitationHash' in link) {
            if(typeof initial!=='string'||initial===password||initial.length>128)return denied();
            if(!link) {
              if(enrollment||!totp.canInvite(operator)||!sameOperatorToken(initial,operator.token))return denied();
            } else {
              if(enrollment!=='invitation'||!await matchesInvitation(initial,link.invitationHash))return denied();
            }
          }
          const preflight=await totp.preflight(operator,code,enrollment);
          if(preflight.kind==='limited')return reply.header('Retry-After',String(preflight.retryAfter)).code(429).send({code:'TOO_MANY_ATTEMPTS',message:'尝试过于频繁，请稍后重试。'});
          if(preflight.kind!=='accepted')return denied();
          if(!link || 'invitationHash' in link) {
            const subjectHash=await identity.verify(email,password);
            if(!subjectHash)return denied();
            binding={email,subjectHash};
          }else if(!await matchesOwner(operator,password,identity))return denied();
        }else if(operator.ownerLogin || initial!==undefined)return denied();
        const result = await totp.check(operator, code, enrollment, Date.now(), binding);
        if (result.kind === 'limited') return reply.header('Retry-After', String(result.retryAfter)).code(429).send({ code: 'TOO_MANY_ATTEMPTS', message: '尝试过于频繁，请稍后重试。' });
        if (result.kind !== 'accepted') return denied();
        if (enrollment || binding) return wrap({ enrolled: true });
        factor = result.factor;
      } catch (error) {
        if (error instanceof DomainError && error.code === 'limited') {
          return reply.header('Retry-After', '60').code(429).send({ code: 'TOO_MANY_ATTEMPTS', message: error.message });
        }
        return reply.code(503).send({ code: 'STAFF_CREDENTIALS_UNAVAILABLE', message: '后台凭证暂不可用，请联系授权运维。' });
      }
    }
    const token = randomBytes(32).toString('base64url'); sessions.set(hash(token).toString('hex'), { operator, expiresAt: Date.now() + sessionDuration, factor });
    reply.header('Set-Cookie', `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=1800` + (totp || request.protocol === 'https' || request.headers.origin?.startsWith('https://') ? '; Secure' : ''));
    return wrap({ userInfo: operatorUser(operator), features: features(operator) });
  };
  if (totp) {
    app.post('/api/v1/auth/totp/login', { config: { rateLimit: throttle }, bodyLimit: 2048, onRequest: loginAdmission() }, login());
    if (totp.invitationOrigin) app.post('/api/v1/auth/totp/activate', { config: { rateLimit: throttle }, bodyLimit: 2048, onRequest: loginAdmission('invitation') }, login('invitation'));
    if (totp.enrollmentOrigin) app.post('/api/v1/auth/totp/enroll', { config: { rateLimit: throttle }, bodyLimit: 2048, onRequest: loginAdmission(true) }, login(true));
  } else {
    app.post('/api/v1/auth/login', { config: { rateLimit: throttle }, bodyLimit: 2048, onRequest: loginAdmission() }, login());
  }
  const recoveryUrl = process.env.CREDITS_COMPANY_ACCOUNT_RECOVERY_URL;
  if (recoveryUrl) {
    const url = new URL(recoveryUrl);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)) || url.username || url.password || url.hash ||
        [...url.searchParams].some(([key, value]) => key !== 'account' || value !== 'recover')) throw new Error('Invalid company account recovery URL');
  }
  const ownerEmailRecovery=totp ? {mailReady:false,requiresOfflineRecoveryCode:true} : registerOwnerRecoveryRoutes(app,source.file,{guard,caller,sameOrigin,headers:common});
  app.get('/api/v1/auth/recovery-options', (_request, reply) => reply.headers(common).send(wrap({
    developerRecovery: 'authorized_server_administrator', managedCredentialFile: source.managed,
    companyAccountRecoveryUrl: recoveryUrl ?? null, ownerEmailRecovery,
    ...(totp?.identity?{companyOwnerOrigin:totp.identity.origin}:{}),
    staffInvitationAllowed: Boolean(totp?.invitationOrigin && new URL(totp.invitationOrigin).host === _request.headers.host),
    staffTotpRequired: Boolean(totp), staffTotpEnrollmentAllowed: Boolean(totp?.enrollmentOrigin && new URL(totp.enrollmentOrigin).host === _request.headers.host),
  })));
  app.get('/api/v1/auth/me', { preHandler: guard }, request => wrap({ userInfo: operatorUser(caller(request)!), features: features(caller(request)!) }));
  app.post('/api/v1/auth/logout', { preHandler: guard }, (request, reply) => {
    if (!sameOrigin(request)) return reply.code(403).send({ message: '来源校验失败。' });
    const cookie = sessionCookie(request);
    if (cookie) sessions.delete(hash(cookie).toString('hex'));
    reply.header('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${totp ? '; Secure' : ''}`); return wrap({ success: true });
  });
  if (registrations && totp) {
    // POST keeps name searches out of request URLs. This is a read-only operation.
    app.post('/api/v1/platform/customers', { preHandler: guard, bodyLimit: 1024 }, async (request, reply) => {
      if (!sameOrigin(request)) return reply.code(403).send({ message: '请从积分后台查看客户。' });
      const operator = caller(request)!;
      const { countOnly = false, ...filterBody } = (request.body ?? {}) as Record<string,unknown>;
      const filter = typeof countOnly === 'boolean' && request.body !== null && typeof request.body === 'object' && !Array.isArray(request.body)
        ? registrationFilter(operator, filterBody) : null;
      if (!filter) return reply.code(400).send({ message: '请检查应用、搜索条件与页码。' });
      try {
        if (countOnly) return wrap({total:(await registrations(filter)).total});
        return wrap(await data.customerPage(operator, registrations, filter));
      }
      catch { return reply.code(503).send({ code: 'CUSTOMERS_UNAVAILABLE', message: '客户表暂不可用，请刷新重试。' }); }
    });
  }
  app.get('/api/v1/credits/admin/overview', { preHandler: guard }, (request, reply) => execute(() => data.overview(caller(request)!), reply));
  app.get('/api/v1/platform/dashboard', { preHandler: guard }, (request, reply) => execute(() => data.dashboard(caller(request)!), reply));
  app.get('/api/v1/platform/admin-policy-overrides', { preHandler: guard }, (request,reply) => {
    if (roleOf(caller(request)!) !== 'developer') return reply.code(403).send({message:'仅限公司所有者。'});
    return wrap({ items: scopedStaff(request).filter(item => item.role === 'admin').map(item => ({
      ...operatorUser(item), userId: item.id, applications:item.applications, reviewer:!!item.readOnlyReviewer,
      developerAllowsCreateUsers: false, effectiveCanCreateUsers: false,
    })) });
  });
  app.get('/api/v1/platform/developer-accounts', { preHandler: guard }, request => wrap({ items: roleOf(caller(request)!) === 'developer' ? scopedStaff(request).filter(item => roleOf(item) === 'developer').map(item => ({ ...operatorUser(item), username: item.id, userId: item.id, status: item.ownerLogin && 'invitationHash' in item.ownerLogin ? 'pending':'active' })) : [] }));
  app.get('/api/v1/platform/subscription-plans', { preHandler: guard }, () => wrap({ items: [] }));
  app.get<{ Querystring: { page?: string; pageSize?: string; applicationCode?: string } }>('/api/v1/platform/transactions', { preHandler: guard }, (request, reply) => {
    const { page = '1', pageSize = '20', applicationCode } = request.query;
    if (!/^\d{1,5}$/.test(page) || Number(page) < 1 || !/^\d{1,3}$/.test(pageSize) || Number(pageSize) < 1 || Number(pageSize) > 100 || applicationCode && !caller(request)!.applications.includes(applicationCode)) return reply.code(400).send({ message: '无效的分页或应用范围。' });
    return execute(() => data.ledger(caller(request)!, Number(page), Number(pageSize), applicationCode), reply);
  });
  registerAdministrationRoutes(app,db,source,{guard,caller,sameOrigin,headers:common,sessionFactor:r=>sessionFactors.get(r)},totp);
  if (staffRewardsEnabled) {
    const benefits=new Benefits(db);
    const benefitPath='/api/v1/platform/subscription-benefits';
    const handleBenefits=async(operation:()=>Promise<unknown>,reply:FastifyReply)=>{
      try{return wrap(await operation())}
      catch(err){
        if(err instanceof DomainError)return reply.code(err.code==='forbidden'?403:err.code==='conflict'?409:400).send({message:err.message});
        return reply.code(503).send({message:'订阅管理暂不可用。'});
      }
    };
    app.get(benefitPath,{preHandler:guard},(req,reply)=>handleBenefits(()=>benefits.dashboard(caller(req)!,scopedStaff(req)),reply));
    app.post<{Body:Parameters<Benefits['change']>[2]}>(benefitPath,{preHandler:guard,bodyLimit:4096,schema:{body:{
      type:'object',required:['kind','reason','idempotencyKey','application','revision'],additionalProperties:false,
      properties:{kind:{enum:['limits','delegate','gift']},reason:{type:'string',minLength:5,maxLength:400},
        application:{type:'string'},idempotencyKey:{type:'string',format:'uuid'},revision:{type:'integer',minimum:0},
        code:{type:'string',pattern:'^[0-9A-F]{16}$'},months:{type:'integer',minimum:1,maximum:24},
        enabled:{type:'boolean'},admin:{type:'string'},limits:{type:'object',additionalProperties:false,
          required:['monthly','shareBps','demo','storageMiB','storageRate'],properties:{monthly:{type:'integer'},shareBps:{type:'integer'},demo:{type:'integer'},storageMiB:{type:'integer'},storageRate:{type:'integer'}}}}
    }}},(req,reply)=>{
      if(!sameOrigin(req))return reply.code(403).send({message:'来源校验失败。'});
      return handleBenefits(()=>benefits.change(caller(req)!,scopedStaff(req),req.body),reply);
    });
  }
  registerBackOfficePricing(app,db,{guard,caller,sameOrigin,headers:common},staffRewardsEnabled, catalog.publication && !!totp, catalog.historyOnly);
  app.post<{Body:Record<string,unknown>}>('/api/v1/platform/users',{preHandler:guard,bodyLimit:4096},(request,reply)=>{
    if(!sameOrigin(request))return reply.code(403).send({message:'来源校验失败。'});
    if(request.body?.targetRole==='user' && ['applicationCode','planCode','initialPoints'].some(k=>k in request.body))return reply.code(400).send({message:'公司账号创建不绑定应用、套餐或初始积分；付费权益须独立处理。'});
    return reply.code(409).send({code:'INTEGRATION_NOT_ACTIVATED',message:'后台代建需接通现有公司统一账号服务。当前未创建账号或发放权益；普通用户可通过公司账号自行注册。'});
  });
  app.all('/api/v1/platform/*', { preHandler: guard }, (request, reply) => {
    if (request.method !== 'GET' && !sameOrigin(request)) return reply.code(403).send({ message: '来源校验失败。' });
    if (request.method==='GET' || request.method==='HEAD') return reply.code(404).send({code:'NOT_FOUND'});
    return reply.code(409).send({ code: 'INTEGRATION_NOT_ACTIVATED', message: '保留的后台操作需先接通公司统一账号、授权及相应支付/结算流程；当前未创建账号、扣款或发放权益。普通用户可通过公司账号自行注册。' });
  });
}
