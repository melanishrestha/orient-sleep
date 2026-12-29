import assets from './assets.js'
import {api,purge,reminders} from './api.js'
const security={
 'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
 'X-Content-Type-Options':'nosniff','X-Robots-Tag':'noindex, nofollow, noarchive',
 'Referrer-Policy':'no-referrer','Permissions-Policy':'camera=(), geolocation=(), microphone=()',
 'Cache-Control':'private, no-store',
}
const json=(error,status)=>Response.json({ok:false,error},{status,headers:security})
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
async function same(a,b){
 if(!a||!b||a.length>300)return false
 const digest=x=>crypto.subtle.digest('SHA-256',new TextEncoder().encode(x))
 const [x,y]=await Promise.all([digest(a),digest(b)])
 if(crypto.subtle.timingSafeEqual)return crypto.subtle.timingSafeEqual(x,y)
 return new Uint8Array(x).every((v,i)=>v===new Uint8Array(y)[i])
}
const secretCookie=env=>'__Host-orient='+env.INVITE+'; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=86400'
function file(path,method,cookie){
 const item=assets[path]
 if(!Array.isArray(item))return json('Page not found.',404)
 const [type,data,binary]=item
 const headers=new Headers(security)
 headers.set('Content-Type',type+(binary?'':'; charset=utf-8'))
 if(cookie)headers.set('Set-Cookie',cookie)
 if(binary)headers.set('Cache-Control','private, max-age=3600')
 return new Response(method==='HEAD'?null:binary?Uint8Array.from(atob(data),c=>c.charCodeAt(0)):data,{headers})
}
async function run(request,env){
 const url=new URL(request.url),path=url.pathname,method=request.method,get=method==='GET'||method==='HEAD'
 const h=request.headers
 const local=env.LOCAL===true && ['127.0.0.1','localhost'].includes(url.hostname)
 if(path==='/health'&&get)return Response.json({ok:true,mode:'test'},{headers:security})
 if(get && path.startsWith('/visit/') && await same(path.slice(7),env.INVITE)){
  const dest=url.searchParams.get('view')==='team'?'/team.html':'/'
  url.searchParams.delete('view')
  return new Response(null,{status:303,headers:{...security,Location:dest+url.search,'Set-Cookie':secretCookie(env)}})
 }
 const guest=(h.get('cookie')||'').split(';').map(s=>s.trim()).find(s=>s.startsWith('__Host-orient='))?.split('=')[1]
 let allowed=local || await same(guest,env.INVITE)
 const resume=url.searchParams.get('resume')
 if(path==='/'&&get&&uuid.test(resume)){
  const valid=await env.DB.prepare("SELECT 1 FROM visits WHERE resume=? AND agreed_at>? AND agreement_version='v1'").bind(resume,Date.now()-2592000000).first()
  if(!valid)return json('The test link has expired.',410)
  return new Response(null,{status:303,headers:{...security,Location:'/#resume='+resume,'Set-Cookie':secretCookie(env)}})
 }
 const ip=h.get('CF-Connecting-IP')||'local'
 if(path.startsWith('/api/') && env.REQUESTS && !(await env.REQUESTS.limit({key:ip})).success)return json('Please wait a minute before trying again.',429)
 if(path.startsWith('/api/unsubscribe/')&&method==='POST'){
  const token=path.split('/').at(-1)
  if(!uuid.test(token)||+h.get('Content-Length')>2048||!h.get('Content-Type')?.includes('application/x-www-form-urlencoded'))return json('Invalid request.',400)
  if(new URLSearchParams(await request.text()).get('List-Unsubscribe')!=='One-Click')return json('Invalid request.',400)
  return api(new Request(url,{method:'POST',body:JSON.stringify({action:'unsubscribe',token})}),env)
 }
 if(path==='/api/flow'){
  if(method!=='POST')return json('Use POST.',405)
  if(h.get('origin')&&h.get('origin')!==url.origin)return json('Origin mismatch.',403)
  if(!h.get('Content-Type')?.startsWith('application/json'))return json('Expected JSON.',415)
  if(!h.has('Content-Length')||+h.get('Content-Length')>12500)return json('Request too large.',413)
  const input=await request.json().catch(()=>null)
  if(!input||typeof input.action!=='string')return json('Invalid request.',400)
  if(input.action==='report'){
   if(!await same(h.get('Authorization'),env.TEAM_KEY?'Bearer '+env.TEAM_KEY:null))return json('A valid team key is required.',401)
  }else if(!allowed&&input.action!=='unsubscribe')return json('Use your demo invitation to continue.',403)
  if(input.action==='claim'&&env.CLAIMS&&!(await env.CLAIMS.limit({key:ip})).success)return json('Please wait a minute before requesting another email.',429)
  const res=await api(new Request(url,{method:'POST',body:JSON.stringify(input)}),env)
  for(const [k,v] of Object.entries(security))res.headers.set(k,v)
  return res
 }
 if(!get)return json('Method unavailable.',405)
 if(['/unsubscribe.html','/unsubscribe.js','/style.css','/media/display.woff2','/media/body.woff2'].includes(path))return file(path,method)
 if(!allowed)return new Response('Private Orient Sleep demo. Open your invitation link to preview the storefront.',{status:403,headers:{...security,'Content-Type':'text/plain; charset=utf-8'}})
 if(path==='/api/config')return Response.json({mail:!!(env.MAIL_FROM&&env.RESEND_API_KEY)},{headers:security})
 return file(path==='/'?'/index.html':path,method)
}
export default {
 async fetch(request,env){
  try{return await run(request,env)}
  catch{console.error(JSON.stringify({event:'request_failed'}));return json('Could not complete this step. Please try again.',503)}
 },
 async scheduled(_,env){await purge(env);await reminders(env,env.PUBLIC_ORIGIN)}
}
