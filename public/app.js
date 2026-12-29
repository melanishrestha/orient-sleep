import {question, result, PRICE} from './quiz.js'

const $ = sel=>document.querySelector(sel)
const dialog=$('#panel'), stage=$('#stage'), msg=$('#msg'), card=$('#invitation')
const url=new URL(location.href)
const params=url.searchParams
const escape=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const controls=(name,label,cls='dark')=>'<button type="button" data-do="'+name+'" class="'+cls+'">'+label+'</button>'
const get=key=>{try{return sessionStorage.getItem(key)}catch{return null}}
const set=(key,val)=>{try{if(val) sessionStorage.setItem(key,val);else sessionStorage.removeItem(key)}catch{}}
const product='<div class="product"><img src="/media/test.jpg" alt="Test kit"><div><b>At-home sleep report</b><small>One patch · One night · Advisor review</small></div></div>'
const price=n=>'$'+Number(n).toFixed(2)
let id, row, delivery, optout, page='', index=0, applied='', busy=false, prev='', tracking=false
let batch=[], timer=0, count=0, lastScroll=-1
async function request(action,data={}) {
 const res=await fetch('/api/flow',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action,id,...data}),keepalive:action==='interactions'})
 const v=await res.json()
 if(!v.ok)throw Object.assign(new Error(v.error||'Unable to save. Try again.'),{status:res.status})
 return v
}
async function call(action,data={}) {
 const v=await request(action,data)
 row=v.row
 delivery=v.delivery
 optout=v.unsubscribeToken
}
function flush(){
 clearTimeout(timer)
 if(!batch.length || !id) return
 const items=batch.splice(0,40)
 request('interactions',{items}).catch(()=>{})
 if(batch.length) timer=setTimeout(flush,250)
}
function track(type,detail=page) {
 if(!tracking || count>=300) return
 count++
 batch.push({type,detail,at:Date.now()})
 clearTimeout(timer)
 timer=setTimeout(flush,batch.length>=20?0:900)
}
const tracked=e=>e.target.closest?.('[data-track],[data-do]')?.dataset
for(const typ of ['click','focusin','focusout','change','pointerover']){
 document.addEventListener(typ,e=>{
  const s=tracked(e)
  if(!s)return
  if(typ==='pointerover' && e.relatedTarget && e.target.contains(e.relatedTarget))return
  track(({focusin:'focus',focusout:'blur',pointerover:'hover'})[typ]||typ,s.track||s.do)
 },true)
}
document.addEventListener('visibilitychange',()=>{track(document.hidden?'hidden':'visible');if(document.hidden)flush()})
window.addEventListener('pagehide',()=>{track('exit');flush()})
function scrollTracker(event){
 const node=event.target===dialog?dialog:document.documentElement
 const at=Math.floor(node.scrollTop/Math.max(1,node.scrollHeight-node.clientHeight)*4)*25
 if(lastScroll!==at){lastScroll=at;track('scroll',String(at))}
}
window.addEventListener('scroll',scrollTracker,{passive:true})
dialog.addEventListener('scroll',scrollTracker,{passive:true})
function render(name,title,html,before='',back=false) {
 page=name
 msg.textContent=''
 $('#back').hidden=!back
 stage.innerHTML=before+'<h2 id="title" tabindex="-1">'+escape(title)+'</h2>'+html
 if(!dialog.open)dialog.showModal()
 dialog.scrollTop=0
 $('#title').focus({preventScroll:true})
}
function intro(){
 render('start','Get your sleep profile',`<p>Answer six short questions. We’ll show you a pattern to explore, a tip for tonight and a discount on a $25 test.</p>
 <div class="note"><b>Independent test site</b>Use fictional answers and an inbox you control. No medical assessment, payment or shipment.</div>
 <form id="consent"><label class="box-check"><input type="checkbox" required data-track="agree"><span>I agree to the demo team storing my answers, quiz activity, ad source, email if provided and test order for up to 30 days.</span></label>
 <button class="dark" data-track="start">Start free quiz</button></form>
 ${controls('privacy','How we use this information','minor center')}`, '<div class="kicker">ABOUT 1 MINUTE &nbsp; / &nbsp; NO SIGN-IN</div>')
}
function ask(i){
 index=i
 const q=question(i,row.answers)
 const progress='<div class="line sub"><span>Question '+(i+1)+' of 6</span><span>Choose one</span></div><div class="progress">'+Array.from({length:6},(_,x)=>'<i class="'+(x<=i?'done':'')+'"></i>').join('')+'</div>'
 render('quiz',q.title,'<div class="options">'+q.options.map((s,v)=>`<button data-do="option" data-track="q${i+1}-option-${v}" data-value="${v}" aria-pressed="${row.answers[i]===v}" class="option ${row.answers[i]===v?'selected':''}">${escape(s)}</button>`).join('')+'</div>',progress,i>0)
}
function profile() {
 const r=result(row.answers)
 render('result',r.title,`<p>${escape(r.summary)}</p><div class="note"><b>Try tonight</b>${escape(r.tip)}</div>
 <h3>A question for your sleep advisor</h3><p>“${escape(r.advisor)}”</p>
 <p class="sub">Based on your answers. This isn’t a diagnosis.</p>
 ${controls(row.email?'offer':'gate',row.email?'See my offer':'Get my test discount')}`,'<div class="kicker">YOUR SLEEP PROFILE</div>',!row.email)
}
function gate(){
 render('email','Get your one-use code',`${product}<p>Save $2, $4 or $6 on the $25 test. Offers vary by shopping preferences or random assignment. Repeat requests keep the original code during this 30-day demo.</p>
 <form id="gate"><label for="email">Your email address</label><input type="email" id="email" data-track="email" autocomplete="email" inputmode="email" required maxlength="254" placeholder="you@example.com">
 <label class="box-check"><input type="checkbox" data-track="reminder" id="reminder"><span>Send me one reminder after 48 hours if I haven’t used the code. I can unsubscribe anytime.</span></label>
 <button class="dark" data-track="claim">${realMail===false?'Show my email preview':'Request my code'}</button></form><p class="sub">${realMail===false?'Preview mode · This version displays the email here. Nothing will be sent.':'You may receive a message with your offer and checkout link.'}</p>`,'',true)
}
function offer(){
 if(row.purchasedAt)return receipt()
 const preview=delivery==='preview'
 const copy=delivery==='failed'?'The email request failed. You can retry after a minute.':delivery==='suppressed'?'No new message was sent. Check your previous email or try again later.':'Check your inbox for your single-use code. You can also open the checkout link in that email.'
 render('offer',row.code?'Save $'+row.discount+' on your test':delivery==='sent'?'Check your inbox':'Your test offer',
 `<p class="sub">${preview?'Demo inbox · No message sent':'Email'} · ${escape(row.email)}</p>
 ${row.code?`<div class="note"><div class="kicker">YOUR ONE-USE CODE</div><div class="flex line"><span class="coupon">${escape(row.code)}</span>${controls('copy','Copy','')}</div><span>Test price &nbsp; <s>$25</s> &nbsp; <b class="price">${price(PRICE-row.discount)}</b></span></div>`:'<p>'+copy+'</p>'}
 ${product}${controls('checkout',row.code?'Try test checkout':'Enter my code')}
 ${!row.code?controls('resend','Request another email','minor center'):''}
 ${optout&&row.consent?'<a class="minor center" href="/unsubscribe.html#'+encodeURIComponent(optout)+'" data-track="unsubscribe">Unsubscribe from reminders</a>':''}
 ${controls('profile','Review my profile','minor center')}${controls('restart','Start a new demo','minor center')}`,
 '<div class="kicker">ORIENT SLEEP &nbsp; / &nbsp; TEST OFFER</div>')
}
function checkout(){
 if(row.purchasedAt)return receipt()
 const amount=applied?row.discount:0
 render('checkout','Test checkout',`${product}<form id="apply"><label for="code">Discount code</label><div class="flex"><input id="code" type="text" required maxlength="45" data-track="code" value="${escape(applied||row.code)}" placeholder="ORIENT-…" autocomplete="off" ${applied?'readonly':''}><button data-track="apply" ${applied?'disabled':''}>${applied?'Applied':'Apply'}</button></div></form>
 <hr class="splitter"><div class="line"><span>One at-home test</span><span>$25.00</span></div>
 <div class="line blue"><span>Discount</span><span>${amount?'−':''}${price(amount)}</span></div><div class="line total"><b>Total</b><b>${price(PRICE-amount)}</b></div>
 <p class="sub">${applied?'Test mode · Nothing will be charged or shipped.':'Apply your one-use code to continue. No card needed.'}</p>
 ${applied?controls('purchase','Place test order · '+price(PRICE-amount)):''}`,'',true)
}
function receipt(){
 render('receipt','Test order complete',`${product}<div class="line"><span>One-time discount</span><b>−${price(row.discount)}</b></div><div class="line total"><span>Simulated total</span><b>${price(row.paid)}</b></div><div class="note">Your code has been redeemed. No charge was made and no kit will be shipped.</div>
 ${controls('restart','Start a new demo')}<a href="/team.html#test" class="minor center" data-track="insights">Team insights</a>`,'<div class="kicker">CONFIRMED &nbsp; / &nbsp; TEST ONLY</div>')
}
function next(){
 if(!row)return intro()
 if(row.purchasedAt)return receipt()
 if(row.email)return offer()
 return row.answers.length<6?ask(row.answers.length):profile()
}
let realMail=null
const config=fetch('/api/config').then(r=>r.json()).then(d=>{realMail=typeof d.mail==='boolean'?d.mail:null}).catch(()=>{})
async function open(resumeId){
 await config
 const existing=resumeId||id||get('visit')
 if(existing&&!row){
  id=existing
  try{await call('status');tracking=true}catch(error){
   if([400,404,410].includes(error.status)){set('visit','');id=null}
   render('restart','Couldn’t open this visit','<p>'+escape(error.message)+'</p>'+controls(id?'quiz':'restart',id?'Try again':'Restart the quiz'))
   return
  }
 }
 next()
}
async function act(action,button){
 if(!action||busy)return
 const links=$('#links')
 links.hidden=action!=='menu'||!links.hidden
 $('.menu').setAttribute('aria-expanded',String(!links.hidden))
 if(action==='menu')return
 if(action==='close'){dialog.close();return}
 if(action==='dismiss'){card.hidden=true;set('dismiss','yes');return}
 busy=true;msg.textContent=''
 if(button)button.disabled=true
 try {
 switch(action){
 case 'quiz':await open();break
 case 'shop':render('shop','The Orion Sleep System','<p>This is a storefront preview. The hardware checkout is disabled. Try the at-home sleep test flow to see the personalized offer.</p>'+product+controls('quiz','Start the sleep quiz'));break
 case 'privacy':
  prev=page
  render('privacy','Your demo data','<p>Orient Sleep is an independent prototype for Orion. Use fictional sleep responses. Only enter an address you control.</p><p>After consent, we log quiz choices, ad tags, clicks, screen size category, scrolling milestones, focus changes and test checkout events. We never record typed text or keystrokes in the activity log. An email address connects your visits and one-use offer.</p><p>The demo team can view your history. Records expire after 30 days. Resend processes email when enabled. No ad pixels, real payment, diagnosis or shipment.</p>'+controls('privacyDone','Got it'));break
 case 'privacyDone':if(prev==='start')intro();else dialog.close();break
 case 'restart':flush();tracking=false;set('visit','');row=null;id=null;applied='';count=0;intro();break
 case 'start':
  id=id||crypto.randomUUID()
  await call('start',{agree:true,source:params.get('utm_source')||'Direct',medium:params.get('utm_medium'),campaign:params.get('utm_campaign'),ad:params.get('utm_content')||params.get('ad_id'),term:params.get('utm_term')})
  set('visit',id);tracking=true;track('viewport',innerWidth<700?'mobile':innerWidth<1100?'tablet':'desktop');track('click','start');next();break
 case 'option':
  button.classList.add('selected')
  await call('answer',{index,value:Number(button.dataset.value)})
  if(index===5)profile();else ask(index+1)
  break
 case 'back':
  track('back',page)
  if(page==='quiz')ask(index-1)
  else if(page==='email')profile()
  else if(page==='result')ask(5)
  else offer()
  break
 case 'profile':profile();break
 case 'gate':gate();break
 case 'claim':case 'resend':
  await call('claim',{email:row.email||$('#email').value.trim(),consent:$('#reminder')?.checked??row.consent})
  offer();break
 case 'offer':offer();break
 case 'copy':await navigator.clipboard.writeText(row.code);button.textContent='Copied';track('copy','code');break
 case 'checkout':await call('checkout');applied='';checkout();break
 case 'apply':{
  const code=$('#code').value.trim()
  await call('apply',{code});applied=code.toUpperCase();checkout();break}
 case 'purchase':await call('purchase',{code:applied});receipt();flush();break
 }
 }catch(e){if(!dialog.open)intro();msg.textContent=e.message||'Please try again.';button?.classList.remove('selected')}
 finally{busy=false;if(button)button.disabled=false}
}
document.addEventListener('click',e=>{
 const target=e.target.closest('[data-do]')
 if(target)act(target.dataset.do,target)
 else if(!$('#links').hidden){$('#links').hidden=true;$('.menu').setAttribute('aria-expanded','false')}
})
dialog.addEventListener('submit',e=>{e.preventDefault();act(({consent:'start',gate:'claim',apply:'apply'})[e.target.id],e.submitter)})
dialog.addEventListener('close',()=>{flush();page=''})
dialog.addEventListener('cancel',e=>{if(busy)e.preventDefault();track('click','close')})
card.hidden=!!get('dismiss')
const resume=params.get('resume')||location.hash.match(/^#resume=([a-f0-9-]+)$/i)?.[1]
if(resume){
 set('visit',resume);history.replaceState({},'',location.pathname)
 open(resume).then(()=>{if(row?.code&&!row.purchasedAt)act('checkout')})
}else if(params.get('quiz')==='1')open()
