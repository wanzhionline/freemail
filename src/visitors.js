import {getInitializedDatabase} from './db/index.js';
import {parseEmailBody} from './email/parser.js';
import {verifyJwt} from './middleware/auth.js';

const ready = new WeakSet();
async function database(env){
  const db=await getInitializedDatabase(env);
  if(!ready.has(db)){
    await db.prepare('CREATE TABLE IF NOT EXISTS v_inbox (id INTEGER PRIMARY KEY REFERENCES mailboxes(id) ON DELETE CASCADE, owner TEXT NOT NULL, expires INTEGER NOT NULL, source TEXT NOT NULL, created INTEGER NOT NULL)').run();
    await db.batch([ ...['owner','expires','source'].map(k=>db.prepare('CREATE INDEX IF NOT EXISTS v_'+k+' ON v_inbox('+k+')'))
    ]);
    ready.add(db);
  }
  return db;
}
const random=()=>crypto.randomUUID().replaceAll('-','');
async function digest(s){
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),b=>b.toString(16).padStart(2,'0')).join('');
}
const answer=(data,status=200,headers={})=>Response.json(data,{status,headers:{'cache-control':'private,no-store',...headers}});
const fail=(error,status=400)=>answer({error},status);
const now=()=>Math.floor(Date.now()/1000);
const setting=(s,d,max)=>Math.min(max,Math.max(1,parseInt(s,10)||d));
export async function dispatch(req,env,ctx,original){
  const url=new URL(req.url), path=url.pathname;
  if((env.JWT_TOKEN||'').length<32 || (env.ADMIN_PASSWORD||'').length<12)
    return new Response('请先在 Worker 机密中设置 JWT_TOKEN（至少32位）和 ADMIN_PASSWORD（至少12位）',{status:503});
  const cookie=req.headers.get('cookie')||'';
  const publicOn=env.PUBLIC_MODE==='true';
  if(path.startsWith('/visitor/')){
    if(!publicOn)return fail('公开模式已关闭',403);
    if(req.method!=='POST'||req.headers.get('origin')!==url.origin||req.headers.get('x-inbox')!=='1')return fail('请求无效',403);
    return visitor(req,env,path,cookie);
  }
  if(path==='/login'||path==='/login.html')return env.ASSETS.fetch(new URL('/html/login',url.origin).href);
  if(publicOn && (path==='/'||path==='/index.html'||path==='/admin'||path==='/admin.html')){
    const identity=await verifyJwt(env.JWT_TOKEN,cookie);
    if(!identity && path.startsWith('/admin'))return Response.redirect(url.origin+'/login',302);
    if(!identity){
      const page=await env.ASSETS.fetch(new URL('/inbox',url.origin).href);
      return new Response(page.body,{status:page.status,headers:{'content-type':'text/html;charset=utf-8','cache-control':'no-store','content-security-policy':"default-src 'self'; style-src 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'" }});
    }
  }
  return original(req,env,ctx);
}
async function visitor(req,env,path,cookie){
  const domains=[...new Set((env.MAIL_DOMAIN||'').toLowerCase().split(/[,\s]+/).filter(d=>/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)))];
  if(!domains.length)return fail('请设置 MAIL_DOMAIN',503);
  const custom=env.ALLOW_CUSTOM_EMAIL==='true';
  const token=cookie.match(/(?:^|;\s*)__Host-inbox=([a-f0-9]{64})(?:;|$)/)?.[1];
  if(!token){
    if(path!=='/visitor/init')return fail('请刷新页面',401);
    return answer({domains,custom,boxes:[]},200,{'Set-Cookie':'__Host-inbox='+random()+random()+'; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000'});
  }
  const owner=await digest(token), db=await database(env), time=now();
  const sql=(s,...args)=>db.prepare(s).bind(...args);
  const body=await req.json().catch(()=>null);
  if(!body||typeof body!=='object')return fail('请求无效');
  const list=async()=>answer({domains,custom,boxes:(await sql('SELECT v.id,m.address,v.expires FROM v_inbox v JOIN mailboxes m ON v.id=m.id WHERE v.owner=? AND v.expires>? ORDER BY v.id DESC',owner,time).all()).results});
  if(path==='/visitor/init')return list();
  if(path==='/visitor/create'){
    const domain=body.domain, prefix=String(body.prefix||'').toLowerCase();
    if(!domains.includes(domain)||prefix&&(!custom||!/^[a-z0-9]{1,20}$/.test(prefix)))return fail('请检查域名和前缀');
    const source=await digest(env.JWT_TOKEN+'|'+(req.headers.get('cf-connecting-ip')||'local'));
    const local=(prefix||'tmp')+random().slice(0,16),address=local+'@'+domain;
    const limit=setting(env.GUEST_MAILBOX_LIMIT,5,30), exp=time+setting(env.MAIL_EXPIRE_HOURS,24,720)*3600;
    const results=await db.batch([
      sql(`INSERT INTO mailboxes(address,local_part,domain,can_login) SELECT ?,?,?,0
       WHERE (SELECT count(*) FROM v_inbox WHERE owner=? AND expires>?)<?
       AND (SELECT count(*) FROM v_inbox WHERE source=? AND created>?)<30`,address,local,domain,owner,time,limit,source,time-3600),
      sql('INSERT INTO v_inbox SELECT id,?,?,?,? FROM mailboxes WHERE address=? AND changes()=1',owner,exp,source,time,address)
    ]);
    if(!results[1].meta.changes)return fail('已达到邮箱数量或每小时创建上限',429);
    return list();
  }
  const id=Number(body.id);
  if(!Number.isSafeInteger(id))return fail('邮箱无效');
  const own='SELECT id FROM v_inbox WHERE id=? AND owner=? AND expires>?';
  if(!await sql(own,id,owner,time).first())return fail('邮箱已到期或不可访问',404);
  if(path==='/visitor/remove'){
    await sql('UPDATE v_inbox SET expires=0 WHERE id=? AND owner=?',id,owner).run();
    return list();
  }
  if(path==='/visitor/list')return answer({messages:(await sql('SELECT id,sender,subject,received_at,verification_code FROM messages WHERE mailbox_id IN ('+own+') ORDER BY id DESC LIMIT 50',id,owner,time).all()).results});
  if(path!=='/visitor/read')return fail('不支持的操作',403);
  const m=await sql('SELECT preview,r2_object_key FROM messages WHERE mailbox_id IN ('+own+') AND id=?',id,owner,time,Number(body.message)||0).first();
  if(!m)return fail('邮件不可访问',404);
  let text=m.preview||'';
  if(m.r2_object_key){
    const obj=await env.MAIL_EML.get(m.r2_object_key);
    if(obj&&obj.size<4000000){
      const parsed=await parseEmailBody(await obj.text());
      text=parsed.text||parsed.html?.replace(/<[^>]+>/g,' ')||text;
    }
  }
  return answer({text:text.slice(0,100000)});
}
export async function cleanup(env){
  if(env.AUTO_DELETE!=='true')return;
  const db=await database(env);
  const rows=(await db.prepare('SELECT m.id,m.r2_object_key FROM v_inbox v JOIN messages m ON m.mailbox_id=v.id WHERE v.expires<=? LIMIT 200').bind(now()).all()).results;
  const keys=rows.map(r=>r.r2_object_key).filter(Boolean);
  if(keys.length)await env.MAIL_EML.delete(keys);
  for(let i=0;i<rows.length;i+=80){
    const ids=rows.slice(i,i+80).map(r=>r.id);
    await db.prepare('DELETE FROM messages WHERE id IN ('+ids.map(()=>'?').join(',')+')').bind(...ids).run();
  }
}


