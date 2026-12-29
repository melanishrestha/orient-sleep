// Update an already provisioned, invite-only Worker through Cloudflare's API.
// Existing Worker secrets survive this update. Configure those in Cloudflare.
import {readFileSync} from 'node:fs'
import './build.mjs'
const {CF_ACCOUNT_ID:acct,CF_API_TOKEN:token,D1_ID:id,PUBLIC_ORIGIN:origin,WORKER_NAME:name}=process.env
if(!acct||!token||!id||!name||!origin||!origin.startsWith('https://')||new URL(origin).origin!==origin|| !/^[a-z0-9-]+$/.test(name))throw Error('Missing account, database ID, API token, Worker name or canonical HTTPS origin.')
const endpoint='https://api.cloudflare.com/client/v4/accounts/'+acct+'/workers/scripts/'+name
async function call(suffix,request={}){
 const headers=new Headers(request.headers)
 headers.set('Authorization','Bearer '+token)
 const response=await fetch(endpoint+suffix,{...request,headers})
 const v=await response.json()
 if(!response.ok||!v.success)throw Error('Cloudflare rejected operation '+response.status+' '+(v.errors||[]).map(e=>e.code).join(','))
 return v.result
}
const prior=await call('/settings')
if(!prior.bindings.some(b=>b.name==='DB'&&(b.id||b.database_id)===id))throw Error('Refusing to switch database on an existing deployment.')
const metadata={main_module:'src/index.js',compatibility_date:'2026-12-28',keep_bindings:['secret_text'],
  bindings:[
   {type:'d1',name:'DB',id},{type:'plain_text',name:'PUBLIC_ORIGIN',text:origin},
   ...['REQUESTS','CLAIMS'].map((name,i)=>({name,type:'ratelimit',namespace_id:String(28756+i),simple:{period:60,limit:i?10:180}}))
  ],placement:{mode:'smart'},observability:{enabled:true,logs:{enabled:true,invocation_logs:false},traces:{enabled:false}}}
const form=new FormData()
form.append('metadata',JSON.stringify(metadata))
for(const file of ['src/index.js','src/api.js','src/email.js','public/quiz.js','src/assets.js'])
 form.append(file,new Blob([readFileSync('dist/'+file)],{type:'application/javascript+module'}),file)
await call('',{method:'PUT',body:form})
await call('/schedules',{method:'PUT',body:JSON.stringify([{cron:'13 * * * *'}]),headers:{'Content-Type':'application/json'}})
console.log('Updated '+name+' and scheduled hourly cleanup and reminders.')
