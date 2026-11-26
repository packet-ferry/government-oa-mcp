// Desktop OAuth: loopback + state + PKCE. Never log credentials or callback URLs.
import http from 'node:http';
import {randomBytes,createHash,timingSafeEqual} from 'node:crypto';
import {readFile,mkdir,writeFile,rename,chmod} from 'node:fs/promises';
import path from 'node:path';
const [input,output,permission="drive.file"]=process.argv.slice(2);
if (!["drive.file", "tasks"].includes(permission)) throw new Error("Unsupported OAuth permission");
const scope = "https://www.googleapis.com/auth/" + permission;
if(!input||!output) throw new Error('Usage: node scripts/google-authorize.mjs CLIENT_JSON OUTPUT_JSON');
const client=JSON.parse(await readFile(input,'utf8')).installed;
if(!client?.client_id||!client?.client_secret) throw new Error('Desktop OAuth client required');
const state=randomBytes(32).toString('base64url'),verifier=randomBytes(48).toString('base64url');
const challenge=createHash('sha256').update(verifier).digest('base64url');
let redirect,busy=false;
const server=http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://127.0.0.1');
  res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','text/plain; charset=utf-8');
  const got=Buffer.from(u.searchParams.get('state')||'');const expected=Buffer.from(state);
  if(u.pathname!='/oauth2callback'||got.length!==expected.length||!timingSafeEqual(got,expected)){res.writeHead(400);res.end('Invalid authorization response.');return;}
  if(busy){res.writeHead(409);res.end('Authorization is being processed.');return;}
  if(u.searchParams.has('error')){res.end('未完成授权，可以关闭此页面。');server.close();clearTimeout(timer);return;}
  const code=u.searchParams.get('code');if(!code){res.writeHead(400);res.end('Missing authorization code.');return;}busy=true;
  try{
    const r=await fetch('https://oauth2.googleapis.com/token',{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),body:new URLSearchParams({client_id:client.client_id,client_secret:client.client_secret,grant_type:'authorization_code',code,redirect_uri:redirect,code_verifier:verifier})});
    if(!r.ok)throw new Error('exchange failed');const t=await r.json();
    if(!t.refresh_token||!t.access_token||!String(t.scope||'').split(' ').includes(scope))throw new Error('required permission missing');
    await mkdir(path.dirname(output),{recursive:true,mode:0o700});const tmp=output+'.tmp-'+process.pid;
    await writeFile(tmp,JSON.stringify({client_id:client.client_id,client_secret:client.client_secret,refresh_token:t.refresh_token,access_token:t.access_token,expires_at:Date.now()+t.expires_in*1000}),{mode:0o600,flag:'wx'});await rename(tmp,output);await chmod(output,0o600);
    res.end('Google 授权已完成，凭据已安全保存。可以关闭此页面并返回工作台。');console.log('GOOGLE_OAUTH_SAVED');
  }catch{res.writeHead(500);res.end('授权未保存，请重新发起授权。');console.error('GOOGLE_OAUTH_FAILED');process.exitCode=1;}
  finally{server.close();clearTimeout(timer);}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));redirect=`http://127.0.0.1:${server.address().port}/oauth2callback`;
const url=new URL('https://accounts.google.com/o/oauth2/v2/auth');url.search=new URLSearchParams({client_id:client.client_id,redirect_uri:redirect,response_type:'code',scope,access_type:'offline',prompt:'consent',state,code_challenge:challenge,code_challenge_method:'S256'}).toString();
if (process.env.OA_GOOGLE_AUTH_URL_STDOUT === '1') console.log(url.href);
else {
  await writeFile('/tmp/oa-google-authorization-url',url.href,{mode:0o600});
  console.log('GOOGLE_OAUTH_READY');
}
const timer=setTimeout(()=>{server.close();console.log('GOOGLE_OAUTH_EXPIRED');},15*60000);
