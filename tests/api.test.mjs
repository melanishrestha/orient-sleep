import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'

// D1 subset backed by SQLite, including rollback of failed batches.
function sqliteFixture() {
  const db = new DatabaseSync(':memory:')
  db.exec(readFileSync(new URL('../migrations/0001.sql', import.meta.url), 'utf8'))
  db.exec(readFileSync(new URL('../migrations/0002.sql', import.meta.url), 'utf8'))
  function prepare(sql, args = []) {
    const stmt = db.prepare(sql)
    return {
      bind: (...values) => prepare(sql, values),
      first: () => stmt.get(...args) ?? null,
      all: () => ({ results: stmt.all(...args) }),
      run() {
        const results = stmt.all(...args)
        return { success: true, results, meta: db.prepare('SELECT changes() AS changes').get() }
      },
    }
  }
  return {
    db, prepare, batch(statements) {
      db.exec('BEGIN')
      try {
        const results = statements.map(s => s.run())
        db.exec('COMMIT')
        return results
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
}

import { api, purge, reminders } from '../src/api.js'
import { PRICE, discount } from '../public/quiz.js'
const origin = 'https://preview.example'
const answers = [0,1,2,3,0,2]
function setup(t, live=false) {
  const DB = sqliteFixture()
  const env = { DB }
  const sent = []
  if (live) {
    Object.assign(env,{RESEND_API_KEY:'test-key',MAIL_FROM:'quiz@example.test'})
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      assert.equal(url,'https://api.resend.com/emails')
      sent.push(JSON.parse(opts.body))
      return Response.json({id:'receipt-id'})
    })
  }
  t.after(() => DB.db.close())
  async function call(action, id, props={}) {
    const req = new Request(origin+'/api/flow',{method:'POST',body:JSON.stringify({action,id,...props})})
    const response = await api(req,env)
    const data = await response.json()
    assert.equal(data.ok,response.ok,action)
    return data
  }
  async function finish(picks=answers,source='Instagram') {
    const id = crypto.randomUUID()
    assert.equal((await call('start',id,{agree:true,source,campaign:'test',ad:'A',medium:'Social',term:'form'})).ok,true)
    for (const [index,value] of picks.entries()) assert.equal((await call('answer',id,{index,value})).ok,true)
    return id
  }
  return {env,db:DB.db,sent,call,finish}
}
test('visit identity, validation, branch edits and bounded interaction capture',async t => {
  const {call}=setup(t)
  const id = crypto.randomUUID()
  assert.equal((await call('status',id)).ok,false)
  await call('start',id,{agree:true,source:'Paid',ad:'shorts'})
  const start = await call('start',id,{agree:true,source:'Spoof'})
  assert.equal(start.row.source,'Paid')
  assert.deepEqual(start.row.events.map(e=>e.type),['start','shown'])
  assert.equal((await call('claim',id,{email:'a@example.com'})).ok,false)
  assert.equal((await call('answer',id,{index:2,value:1})).ok,false)
  assert.equal((await call('answer',id,{index:0,value:-1})).ok,false)
  await call('answer',id,{index:0,value:2})
  await call('answer',id,{index:1,value:2})
  const edited = await call('answer',id,{index:0,value:3})
  assert.deepEqual(edited.row.answers,[3])
  assert.match(edited.row.events.at(-1).detail,/Q2 · How long/)
  assert.equal((await call('interactions',id,{items:[
    {type:'copy',detail:'email'}, {type:'password',detail:'Private'},
    {type:'focus',detail:'private@example.com'}, {type:'purchase',detail:'yes'},
  ]})).recorded,2)
  const current=await call('status',id)
  assert.deepEqual(current.row.events.slice(-2).map(e=>e.detail),['email',''])
  for(let i=0;i<9;i++) await call('interactions',id,{items:Array(60).fill({type:'click',detail:'q2-option-3'})})
  assert.equal((await call('status',id)).row.events.length,308)
})
test('normalized sticky offers, single checkout under concurrency, first-touch attribution',async t => {
  const {call,finish}=setup(t)
  const a=await finish(), b=await finish([1,3,0,2,2,0],'Search')
  assert.equal((await call('claim',a,{email:'test@'})).ok,false)
  const claim=await call('claim',a,{email:'  User@Example.test ',consent:true})
  const code=claim.row.code
  assert.ok(code)
  assert.equal(claim.delivery,'preview')
  assert.equal(claim.row.email,'user@example.test')
  assert.equal((await call('claim',a,{email:'other@example.test'})).ok,false)
  assert.equal((await call('answer',a,{index:0,value:1})).ok,false)
  const again=await call('claim',b,{email:'user@example.test'})
  assert.equal(again.row.code,code)
  assert.equal(again.row.arm,claim.row.arm)
  assert.equal(again.row.discount,claim.row.discount)
  assert.ok([2,4,6].includes(claim.row.discount))
  if(claim.row.arm==='personalized') assert.equal(claim.row.discount,discount(answers))
  assert.equal((await call('checkout',b)).ok,true)
  assert.equal((await call('apply',b,{code:'wrong'})).ok,false)
  assert.equal((await call('apply',b,{code:code.toLowerCase()})).ok,true)
  assert.equal((await call('purchase',b,{code:'invalid'})).ok,false)
  const race=await Promise.all([call('purchase',b,{code}),call('purchase',b,{code})])
  assert.equal(race.filter(v=>v.ok).length,1)
  assert.equal((await call('purchase',a,{code})).ok,false)
  const {rows}=await call('report')
  assert.equal(rows.length,2)
  assert.equal(rows.filter(r=>r.purchasedAt).length,1)
  const first=rows.find(r=>r.first)
  assert.equal(first.paid,PRICE-claim.row.discount)
  assert.equal(first.source,'Instagram')
  assert.equal(first.medium,'Social')
  assert.equal(first.term,'form')
  assert.equal(rows.every(r=>r.leadId===a),true)
  assert.equal(rows.flatMap(r=>r.events).filter(e=>e.type==='purchase').length,1)
  assert.ok(rows.every(r=>!r.code))
})
test('live mail uses a separate return link and never reveals prior redemption to repeat claimants',async t=>{
  const {call,finish,sent}=setup(t,true)
  const a=await finish()
  const claim=await call('claim',a,{email:'user@example.test',consent:true})
  assert.equal(claim.delivery,'sent')
  assert.equal(sent.length,1)
  assert.ok(!sent[0].text.includes('wake up'))
  assert.equal(claim.row.code,undefined)
  assert.equal(claim.unsubscribeToken,undefined)
  const resume=sent[0].text.match(/resume=([a-f0-9-]+)/)[1]
  assert.notEqual(resume,a)
  const status=await call('status',resume)
  assert.equal(status.row.id,resume)
  assert.ok(status.row.code)
  assert.ok(sent[0].text.includes(status.row.code))
  assert.ok(sent[0].text.includes('/unsubscribe.html#'+status.unsubscribeToken))
  assert.ok((await call('purchase',resume,{code:status.row.code})).ok)
  const b=await finish()
  assert.equal((await call('claim',b,{email:'user@example.test'})).delivery,'suppressed')
  assert.equal(sent.length,1)
  for(const id of [a,b]) {
    const {row}=await call('status',id)
    assert.equal(row.purchasedAt,undefined)
    assert.equal(row.code,undefined)
    assert.equal(row.events.some(e=>e.type==='purchase'),false)
  }
})
test('48-hour reminder skips unsubscribed, already paid, too recent and unconsented addresses',async t=>{
  const {call,finish,sent,db,env}=setup(t,true)
  for (let i=0;i<5;i++) {
    const id=await finish()
    await call('claim',id,{email:'person'+i+'@example.test',consent:i!==0})
    if(i===1) {
      const token=sent[i].text.split('#').at(-1)
      assert.ok((await call('unsubscribe',null,{token})).ok)
      assert.ok((await call('unsubscribe',null,{token})).ok)
    }
    if(i===2) {
      const code=sent[i].text.match(/ORIENT-[0-9A-F]+/)[0]
      assert.ok((await call('purchase',id,{code})).ok)
    }
  }
  assert.equal((await reminders(env,origin)).sent,0)
  db.prepare('UPDATE offers SET issued=issued-? WHERE email<>?').run(48*3600000,'person4@example.test')
  assert.equal((await reminders(env,origin)).sent,1)
  assert.equal((await reminders(env,origin)).sent,0)
  assert.equal(sent.length,6)
  assert.deepEqual(sent.at(-1).to,['person3@example.test'])
})

test('explicit consent required before any records, including drop-off events',async t=>{
  const {call,db}=setup(t)
  const id=crypto.randomUUID()
  for(const agree of [false, undefined, 1, 'true']) {
    assert.equal((await call('start',id,{agree})).ok,false)
  }
  assert.equal((await call('interactions',id,{items:[{type:'click'}]})).ok,false)
  for(const table of ['visits','events']) assert.equal(db.prepare('SELECT COUNT(*) AS n FROM '+table).get().n,0)
  const {row}=await call('start',id,{agree:true})
  assert.equal(row.agreedAt,row.started)
  assert.equal(row.agreementVersion,'v1')
})

test('cutoff immediately hides linked returns and expired visits, then purge removes children first',async t=>{
  const {call,db,finish,env}=setup(t)
  const original=await finish(), returning=await finish(), active=await finish(), stale=await finish()
  const offer=await call('claim',original,{email:'one@example.test',consent:true})
  await call('claim',returning,{email:'one@example.test'})
  await call('claim',active,{email:'active@example.test'})
  await call('claim',stale,{email:'old@example.test',consent:true})
  await call('purchase',returning,{code:offer.row.code})
  const deadline=Date.now()-30*86400000
  db.prepare('UPDATE visits SET agreed_at=? WHERE id IN (?,?)').run(deadline,original,stale)
  db.prepare('UPDATE offers SET issued=? WHERE visit=?').run(deadline,stale)
  for(const id of [original,returning,stale]) {
    assert.equal((await call('status',id)).ok,false)
    assert.equal((await call('checkout',id)).ok,false)
  }
  assert.equal((await call('unsubscribe',null,{token:offer.unsubscribeToken})).ok,false)
  assert.equal((await reminders(env,origin)).preview,0)
  assert.deepEqual((await call('report')).rows.map(r=>r.id),[active])
  assert.equal((await purge(env)).visits,3)
  assert.equal((await purge(env)).visits,0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM offers').get().n,1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n,0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events WHERE visit<>?').get(active).n,0)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  const fresh=await call('claim',await finish(),{email:'one@example.test'})
  assert.notEqual(fresh.row.code,offer.row.code)
})

test('failed and suppressed attempts are distinct. A retry reuses the provider key',async t=>{
  const {call,finish,db,env}=setup(t)
  Object.assign(env,{RESEND_API_KEY:'test-key',MAIL_FROM:'quiz@example.test'})
  const keys=[]
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    keys.push(options.headers['Idempotency-Key'])
    return keys.length===1 ? Response.json({error:'Rejected'},{status:400}) : Response.json({id:'receipt-id'})
  })
  const id=await finish(), args={email:'one@example.test'}
  assert.equal((await call('claim',id,args)).delivery,'failed')
  assert.equal((await call('status',id)).delivery,'failed')
  assert.equal((await call('claim',id,args)).delivery,'suppressed')
  assert.equal(keys.length,1)
  db.prepare('UPDATE offers SET attempted=attempted-60001').run()
  assert.equal((await call('claim',id,args)).delivery,'sent')
  assert.equal(keys.length,2)
  assert.equal(keys[0],keys[1])
  const record=(await call('report')).rows[0]
  assert.deepEqual(record.events.map(e=>e.type).filter(x=>x.startsWith('email_')),
    ['email_failed','email_suppressed','email_sent'])
})

// Optional end-to-end API load check. No network, no live visitors, no D1 charges.
// Run with ORION_BULK=1 node --test tests/api.test.mjs
if (process.env.ORION_BULK === '1') test('bulk run through SQLite and the API',async t=>{
  const {call,finish,db}=setup(t)
  const size=1200
  const counts={random:{2:0,4:0,6:0},personalized:{2:0,4:0,6:0}}
  const codes=new Set()
  let gross=0, repeats=0, races=0
  for(let n=0;n<size;n++) {
    const email='bulk'+n+'@example.test'
    const picks=[n%4,(n>>2)%4,(n>>4)%4,(n>>6)%4,n%3,(n>>1)%4]
    const original=await finish(picks)
    const {row}=await call('claim',original,{email,consent:n%2===0})
    assert.ok(!codes.has(row.code))
    codes.add(row.code)
    assert.ok([2,4,6].includes(row.discount))
    if(row.arm==='personalized') assert.equal(row.discount,discount(picks))
    counts[row.arm][row.discount]++
    gross+=PRICE-row.discount
    const payload={code:row.code}
    assert.ok((await call('checkout',original)).ok)
    assert.ok((await call('apply',original,payload)).ok)
    if(n%12===0) {
      const other=await finish(picks.map(v=>3-v),'Returning')
      const repeat=await call('claim',other,{email:' '+email.toUpperCase()+' '})
      assert.equal(repeat.row.code,row.code)
      assert.equal(repeat.row.arm,row.arm)
      assert.equal(repeat.row.discount,row.discount)
      repeats++
      assert.ok((await call('checkout',other)).ok)
      assert.ok((await call('apply',other,payload)).ok)
      const both=await Promise.all([call('purchase',other,payload),call('purchase',original,payload)])
      assert.equal(both.filter(x=>x.ok).length,1)
      races++
    } else assert.ok((await call('purchase',original,payload)).ok)
    assert.equal((await call('purchase',original,payload)).ok,false)
  }
  const {rows}=await call('report')
  assert.equal(rows.length,size+repeats)
  assert.equal(rows.filter(r=>r.first).length,size)
  assert.equal(rows.filter(r=>r.purchasedAt).length,size)
  assert.equal(rows.filter(r=>!r.first && r.purchasedAt).length,0)
  assert.equal(rows.reduce((sum,r)=>sum+(r.paid||0),0),gross)
  const tally=db.prepare(`SELECT count(*) AS events, sum(kind='purchase') AS purchases FROM events`).get()
  assert.equal(tally.events,rows.reduce((n,r)=>n+r.events.length,0))
  assert.equal(tally.purchases,size)
  for(const arm of Object.values(counts)) assert.ok(Object.values(arm).every(n=>n>0))
  t.diagnostic(JSON.stringify({counts,unique:size,visits:rows.length,repeats,races,gross,...tally}))
})
