import test from 'node:test'
import assert from 'node:assert/strict'
import { sendCode } from '../src/email.js'

// All fetch calls are intercepted. No delivery occurs under this test suite.
const env={RESEND_API_KEY:'test-fixture',MAIL_FROM:'Orient Sleep <demo@example.test>'}
const data={
  env,origin:'https://quiz.example.test',email:'alice+quiz@example.test',
  code:'ORION-123ABCDEF456',discount:4,key:'quiz-1234',
  resume:'00000000-0000-4000-b000-000000000001',
  unsubscribe:'00000000-0000-4000-b000-000000000002',
  reminder:false,
}
const accepted=()=>Response.json({id:'receipt-1'})

function intercept(t,next=accepted) {
  const calls=[]
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    calls.push({url,...init})
    return next(calls.length)
  })
  return calls
}

test('one recipient, private return URL, HTML and text agree, no third party content or quiz responses',async t=>{
  const calls=intercept(t)
  for (const discount of [2,4,6]) {
    const result=await sendCode({...data,discount,answers:['private answer'],source:'private campaign'})
    assert.equal(result,'sent')
    const {url,method,headers,body,redirect,signal}=calls.at(-1)
    assert.equal(url,'https://api.resend.com/emails')
    assert.equal(method,'POST')
    assert.equal(redirect,'error')
    assert.ok(signal instanceof AbortSignal)
    assert.equal(headers['Idempotency-Key'],data.key)
    assert.equal(headers.Authorization,'Bearer test-fixture')
    const mail=JSON.parse(body)
    assert.equal(mail.from,env.MAIL_FROM)
    assert.deepEqual(mail.to,[data.email])
    assert.ok(!mail.headers)
    assert.ok(mail.subject.includes('Orient Sleep'))
    for(const content of [mail.html,mail.text]) {
      for(const expected of [data.code,'$25','$'+discount,'$'+(25-discount),
        'https://quiz.example.test/?resume='+data.resume,
        'https://quiz.example.test/unsubscribe.html#'+data.unsubscribe,
        'No affiliation with Orion Sleep','No payment','no kit']) assert.ok(content.includes(expected),expected)
      assert.ok(!content.includes(data.email))
    }
    assert.doesNotMatch(mail.html,/<img|<script|<form|<iframe|\ssrc=/i)
    assert.doesNotMatch(body,/private answer|private campaign|test-fixture/)
  }
  assert.equal(calls.length,3)
})

test('opt-in reminder has a visible unsubscribe link and one-click POST headers',async t=>{
  const calls=intercept(t)
  const result=await sendCode({...data,reminder:true,origin:data.origin+'/',key:'reminder-1234'})
  assert.equal(result,'sent')
  const mail=JSON.parse(calls[0].body)
  assert.ok(mail.text.includes('one reminder'))
  assert.ok(mail.html.includes('Unsubscribe from reminders'))
  assert.equal(mail.headers['List-Unsubscribe'],'<'+data.origin+'/api/unsubscribe/'+data.unsubscribe+'>')
  assert.equal(mail.headers['List-Unsubscribe-Post'],'List-Unsubscribe=One-Click')
  assert.equal(calls[0].headers['Idempotency-Key'],'reminder-1234')
})

test('missing setup returns preview without a network request',async t=>{
  const calls=intercept(t)
  for (const config of [{},{...env,MAIL_FROM:' '},{...env,RESEND_API_KEY:''}])
    assert.equal(await sendCode({...data,env:config}),'preview')
  assert.equal(calls.length,0)
})

test('invalid recipients, headers, prices and links never send',async t=>{
  const calls=intercept(t)
  for(const override of [
    {email:'test'}, {email:'one@example.test,two@example.test'},
    {email:'a@example.test\r\nBcc:x@example.test'},
    {env:{...env,MAIL_FROM:'from@example.test\r\nReply-To: a@example.test'}},
    {env:{...env,RESEND_API_KEY:'abc\r\nxyz'}}, {key:'test\r\nabc'},
    {code:'<b>hi</b>'},{discount:'4'},{discount:25},
    {origin:'https://username@example.test/'}, {origin:'https://example.test/path?x=4'},
    {origin:'http://example.test'}, {resume:'malformed'}, {unsubscribe:'not-an-id'},
  ]) assert.equal(await sendCode({...data,...override}),'failed')
  assert.equal(calls.length,0)
})

test('malformed or unsuccessful provider responses never count as sent',async t=>{
  const replies=[
    new Response('<html>Gateway</html>'),Response.json({ok:true}),
    Response.json({id:'  '}),Response.json({id:123}),Response.json({id:'x',error:'error'}),
    Response.json({id:'receipt'},{status:422}),new Response('',{status:401}),
    new Response('',{status:429,headers:{'Retry-After':'60'}}),
  ]
  const count=replies.length
  const calls=intercept(t,()=>replies.shift())
  for(let i=0;i<count;i++) assert.equal(await sendCode(data),'failed')
  assert.equal(calls.length,count)
})

test('retry transient failures once with identical idempotency key and exact body',async t=>{
  const calls=intercept(t,n=>n===1?new Response('',{status:503}):accepted())
  assert.equal(await sendCode(data),'sent')
  assert.equal(calls.length,2)
  assert.equal(calls[0].headers['Idempotency-Key'],calls[1].headers['Idempotency-Key'])
  assert.equal(calls[0].body,calls[1].body)
})

test('timeouts and network errors stay bounded',async t=>{
  const calls=intercept(t,()=>{ throw new TypeError('Network unavailable') })
  assert.equal(await sendCode(data),'failed')
  assert.equal(calls.length,2)
})
