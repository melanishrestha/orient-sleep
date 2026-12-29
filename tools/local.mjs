// Runs the same API and browser application with an isolated in-memory D1 substitute.
import {createServer} from 'node:http'
import {readFileSync,readdirSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {randomBytes} from 'node:crypto'
import './build.mjs'
const {default:worker}=await import('../dist/src/index.js')
const db=new DatabaseSync(':memory:')
for(const f of readdirSync('migrations').filter(f=>f.endsWith('.sql')).sort())db.exec(readFileSync('migrations/'+f,'utf8'))
function prepare(sql,args=[]){
 const stmt=db.prepare(sql)
 return {bind:(...values)=>prepare(sql,values),first:()=>stmt.get(...args)??null,all:()=>({results:stmt.all(...args)}),
 run(){const results=stmt.all(...args);return {results,meta:db.prepare('SELECT changes() AS changes').get()}}}
}
const DB={prepare,batch(stmts){db.exec('BEGIN');try{const res=stmts.map(s=>s.run());db.exec('COMMIT');return res}catch(e){db.exec('ROLLBACK');throw e}}}
const port=Number(process.env.PORT||4173)
const origin='http://127.0.0.1:'+port
const env={DB,LOCAL:true,TEAM_KEY:process.env.TEAM_KEY||'local-demo-only',INVITE:randomBytes(32).toString('hex'),PUBLIC_ORIGIN:origin}
createServer(async(req,res)=>{
 const chunks=[]
 for await(const c of req)chunks.push(c)
 const body=chunks.length?Buffer.concat(chunks):undefined
 const response=await worker.fetch(new Request(origin+req.url,{method:req.method,body,headers:req.headers}),env)
 res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()))
}).listen(port,'127.0.0.1',()=>console.log('In-memory preview on '+origin+' (no email delivery)'))
