import {LABELS,question,PRICE} from './quiz.js';
import {sample,stats,DAY,PRICES,leadRank,questionSteps} from './analysis.js';
import {synthetic} from './synthetic.js';

const $=sel=>document.querySelector(sel);
const escapeMap={'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'};
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>escapeMap[c]);
const fmt=n=>n.toLocaleString('en-US');
const pct=n=>n==null?'—':(100*n).toFixed(1)+'%';
const pp=n=>(n>0?'+':'')+(100*n).toFixed(1);
const money=n=>'$'+n.toLocaleString('en-US',{maximumFractionDigits:2});
const date=t=>new Date(t).toLocaleDateString('en-US',{month:'short',day:'numeric'});
const when=t=>date(t)+' · '+new Date(t).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit',second:'2-digit'});
const pctOf=(k,n)=>n?pct(k/n):'—';
const count=s=>fmt(s.k)+' / '+fmt(s.n);
const sum=(list,key)=>list.reduce((total,r)=>total+(r[key]||0),0);
const tabs=['Answer signals','Offers','Drop-off','Ad links','Today’s leads','Visitor history'];
let demo=true,now=Date.now(),allRows=[],report,tab=0,questionId=5,branch=0,price=0;
let key='',loadId=0;
const fakeRows=synthetic(now);
const text=(label,value,detail)=>`<div class="kpi"><span>${label}</span><strong>${value}</strong><small>${detail}</small></div>`;
const table=(columns,rows)=>`<div class="scroll"><table><thead><tr>${columns.map(c=>`<th scope="col">${c}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
const line=(...cells)=>`<tr>${cells.map((v,i)=>i?`<td>${v}</td>`:`<th scope="row">${v}</th>`).join('')}</tr>`;
const bar=(p,cls='')=>`<svg class="meter ${cls}" height="9" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true"><rect width="100" height="10"/><rect width="${Math.min(100,Math.max(0,100*(p||0)))}" height="10"/></svg>`;
const rateCell=s=>`<div class="rate">${bar(s.rate?.p)}<strong>${pct(s.rate?.p)}</strong></div>`;
const ci=s=>s.rate?pct(s.rate.low)+' – '+pct(s.rate.high):'—';
const empty=t=>`<p class="empty">${t}</p>`;
const options=(titles,selected)=>titles.map((v,i)=>`<option value="${i}" ${i===selected?'selected':''}>${esc(v)}</option>`).join('');

function switchMode(toDemo) {
  demo=toDemo;
  key='';
  loadId++;
  tab=0; questionId=5; branch=0; price=0;
  for(const b of document.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed',String((b.dataset.mode==='sample')===demo));
  if(demo) show(fakeRows);
  else lock();
}
function lock() {
  key=''; loadId++; allRows=[]; report=null;
  $('#range').textContent='Restricted access';
  $('#notice').textContent='Test visits only · No real payments or shipments.';
  $('#summary').replaceChildren(); $('#reports').replaceChildren();
  $('#panel').innerHTML=`<form id="login" class="box">
    <h2>Open test visits</h2><p>Enter your team key to view recorded sessions and test orders.</p>
    <div class="cluster"><input type="password" name="key" required placeholder="Team key" aria-label="Team key" autocomplete="off"><button class="primary">View reports</button></div>
    <p role="alert" id="failure"></p></form>`;
  $('#login').onsubmit=e=>{ e.preventDefault(); key=e.target.elements.key.value.trim(); e.target.reset(); load(); };
}
async function load() {
  const request=++loadId;
  const trigger=$('#login button')||$('#reload');
  trigger.disabled=true;
  try {
    const res=await fetch('/api/flow',{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json','Authorization':'Bearer '+key},body:JSON.stringify({action:'report'})});
    const body=await res.json();
    if(request!==loadId) return;
    if(!res.ok || !body.ok || !Array.isArray(body.rows)) throw new Error(body.error||'Unable to open test visits.');
    now=Date.now();
    show(body.rows);
  } catch(e) {
    if(request!==loadId) return;
    lock();
    $('#failure').textContent=e instanceof SyntaxError?'Check your connection and try again.':e.message;
  }
}
function show(rows) {
  allRows=rows.slice().sort((a,b)=>b.started-a.started);
  report=sample(allRows,now);
  const {visits,offers,random}=report;
  const paid=offers.filter(r=>r.purchasedAt);
  const mature=stats(random);
  $('#range').textContent='Last 30 days · '+date(now-DAY*30)+' – '+date(now);
  $('#notice').innerHTML=demo?
    '<span><b>Simulated data</b> · All visitors and purchases are fictional. These patterns are examples only.</span>':
    '<span><b>Test visits</b> · Recorded activity and sandbox orders only.</span><div class="cluster"><button id="reload">Refresh</button><button id="lock">Lock reports</button></div>';
  if(!demo) {$('#reload').onclick=load;$('#lock').onclick=lock;}
  $('#summary').innerHTML=[
    text('Quiz visits',fmt(visits.length),pctOf(visits.filter(v=>v.answers.length===6).length,visits.length)+' finished'),
    text('First offers',fmt(offers.length),'Unique emails'),
    text('Test orders',fmt(paid.length),money(sum(paid,'paid'))+' after discounts'),
    text('7-day conversion',pct(mature.rate?.p),count(mature)+' random offers'),
  ].join('');
  $('#reports').innerHTML=tabs.map((name,i)=>`<button data-tab="${i}">${name}</button>`).join('');
  $('#reports').onclick=e=>{if(e.target.dataset.tab) openTab(+e.target.dataset.tab);};
  openTab(tab);
}
function openTab(i) {
  tab=i;
  for(const b of document.querySelectorAll('[data-tab]')) {
    if(+b.dataset.tab===tab) {
      b.setAttribute('aria-current','page');
      if(b.offsetLeft-$('#reports').scrollLeft+b.offsetWidth>innerWidth || b.getBoundingClientRect().left<0)
        b.scrollIntoView({block:'nearest',inline:'nearest'});
    } else b.removeAttribute('aria-current');
  }
  const panel=$('#panel');
  panel.innerHTML=[signals,offers,dropoff,ads,leads,history][tab]();
  if(tab===0) for(const id of ['question','price','branch']) {
    const picker=$('#'+id);
    if(picker) picker.onchange=()=>{
      if (id==='question') questionId=+picker.value;
      if (id==='price') price=+picker.value;
      if (id==='branch') branch=+picker.value;
      openTab(0);
      $('#'+id).focus({preventScroll:true});
    };
  }
  if(tab===5) search();
}

function signals() {
  const {delta:d,soon,later,random,offers,mature}=report;
  const enough=d.gap!==undefined;
  const chart=(name,value,group,cls='')=>`<div class="compare"><div class="row"><span>${name}</span><b>${pct(value)}</b></div>${bar(value,cls)}<small>${count(stats(group))} bought a test</small></div>`;
  const selected=question(questionId,[branch]);
  const relevant=random.filter(r=>(!price||r.discount===price) && (questionId!==1||r.answers[0]===branch));
  return `<div class="feature">
    <div>
      <div class="label">Primary comparison · 7 days</div>
      <h2>Does purchase timing predict a sale?</h2>
      ${enough?`<p class="delta">${pp(d.gap)} <span>percentage points</span></p>
      <p>Approx. 95% interval from ${pp(d.low)} to ${pp(d.high)} points.</p>`:
      '<p class="note">Waiting for at least 10 people in each timing group at each discount, all with seven days of follow-up.</p>'}
    </div>
    <div>${chart('Today or this week',d.a,soon)}${chart('Comparing or researching',d.b,later,'soft')}</div>
  </div>
  <details><summary>How this comparison works</summary>
  <p>We count the first offer per email from visits started in this window. Each buyer has seven days from that offer to place an order. ${fmt(offers.length-mature.length)} offers are still waiting for a full week. We compare answers only among the ${fmt(random.length)} people assigned random discounts with a full week of follow-up.</p>
  <p>Rates above give equal weight to all three discounts. Counts are unweighted. The difference uses an approximate interval combining independent Wilson limits. This is an association among code claimants. It cannot prove that a response caused a sale.</p>
  ${table(['Amount off','Soon · orders / offers','Later · orders / offers'],PRICES.map((v,i)=>line(money(v),count(d.left[i]),count(d.right[i]))))}
  </details>
  <div class="row space"><h2>Explore answers</h2><div class="cluster">
    <select id="question" aria-label="Question">${options(LABELS,questionId)}</select>
    ${questionId===1?`<select id="branch" aria-label="Sleep challenge">${options(question(0).options,branch)}</select>`:''}
    <select id="price" aria-label="Discount"><option value="0">All random offers</option>${PRICES.map(v=>`<option value="${v}" ${price===v?'selected':''}>$${v} off</option>`).join('')}</select>
  </div></div>
  <p class="note">${esc(selected.title)}</p>
  ${table(['Answer','Orders / offers','7-day rate','95% interval'],selected.options.map((label,i)=>{
    const s=stats(relevant.filter(r=>r.answers[questionId]===i));
    return line(esc(label),count(s),rateCell(s),ci(s));
  }))}
  <p class="note">Raw rates and Wilson intervals. These exploratory comparisons can turn up chance patterns. Check them on a later cohort before changing the quiz.</p>`;
}

function offers() {
  const {random,personal}=report;
  const statsLine=(label,group)=>{
    const s=stats(group);
    return line(label,count(s),rateCell(s),ci(s),s.n?money(s.revenue/s.n):'—');
  };
  return `<h2>Which offer earns more per claimant?</h2>
  <p class="note">At first claim, each email has an equal chance of a personalized or randomly drawn offer. A repeat claim keeps the original assignment.</p>
  ${table(['First assignment','Orders / offers','7-day rate','95% interval','Revenue / offer'],[statsLine('Personalized',personal),statsLine('Random',random)])}
  <h2 class="space">Price comparison</h2>
  <p class="note">Only randomly assigned offers with a full seven days of follow-up. Each discount is equally likely.</p>
  ${table(['Discount · test price','Orders / offers','7-day rate','95% interval','Revenue / offer'],PRICES.map(value=>statsLine('$'+value+' off · $'+(PRICE-value),random.filter(r=>r.discount===value))))}
  <p class="note">Revenue here covers test orders only, before fulfillment costs. Every offer includes a discount, so there is no full-price comparison.</p>`;
}

function dropoff() {
  const {visits,offers}=report;
  const steps=questionSteps(visits,LABELS.length,now);
  const paid=offers.filter(r=>r.purchasedAt);
  const stages=[
    ['Visits',visits.length],['Results',visits.filter(r=>r.answers.length===6).length],
    ['First offers',offers.length],['Test orders',paid.length],
  ];
  if(demo) stages.push(['Activated',paid.filter(r=>r.activatedAt).length],['Advisor calls',paid.filter(r=>r.advisorAt).length],['System orders',paid.filter(r=>r.systemAt).length]);
  return `<h2>From visit to ${demo?'Sleep System':'test order'}</h2>
  <div class="funnel">${stages.map(([name,n])=>`<div><small>${name}</small><b>${fmt(n)}</b>${bar(visits.length?n/visits.length:0)}</div>`).join('')}</div>
  <p class="note">Visits and results include repeat sessions. From the first offer onward, each email counts once. ${demo?'Activation, advisor calls and Sleep System sales are fictional.':'Activation, advisor and Sleep System feeds are not connected.'}</p>
  <h2 class="space">Where visitors stop</h2>
  ${table(['Step','Viewed','Answered','Pending','Left','Drop-off'],steps.map((s,i)=>line(
    'Q'+(i+1)+' · '+esc(LABELS[i]),fmt(s.viewed),fmt(s.answered),fmt(s.pending),fmt(s.dropped),
    `<div class="rate">${bar(s.dropped/(s.viewed||1),'warn')}<b>${pctOf(s.dropped,s.viewed)}</b></div>`)))}
  <p class="note">A visit counts once per step. An unanswered question counts as a drop after 30 minutes without activity. Pending visits may still finish.</p>`;
}
const origin=r=>[r.source||'Direct',r.campaign,r.ad].filter(Boolean).map(esc).join(' · ');
function ads() {
  const groups=new Map();
  for(const r of report.visits) {
    const k=JSON.stringify([r.source,r.campaign,r.ad]);
    if(!groups.has(k)) groups.set(k,{first:r,count:0,orders:0,revenue:0,systems:0,total:0});
    const g=groups.get(k);
    g.count++;
    if(r.first!==false && r.purchasedAt){
      g.orders++;
      g.revenue+=r.paid||0;
      g.systems+=Number(!!r.systemAt);
      g.total+=(r.paid||0)+(r.systemPaid||0);
    }
  }
  const sorted=[...groups.values()].sort((a,b)=>b.orders-a.orders||b.count-a.count);
  return `<h2>Which links brought buyers?</h2>
    <p class="note">Orders follow the source of the first code claim, even on a later visit. Includes recent visits still in progress.</p>
    ${!sorted.length?empty('No visits recorded.'):table(['Source · campaign · ad','Visits','Test orders','Orders / visits','Test sales',...(demo?['Systems','Total sales']:[])],sorted.map(g=>line(origin(g.first),fmt(g.count),fmt(g.orders),pctOf(g.orders,g.count),money(g.revenue),...(demo?[fmt(g.systems),money(g.total)]:[]))))}
    <p class="note">${demo?'System sales use a fictional $2,195 order amount. ':''}These counts describe where orders came from. They cannot show how many extra orders advertising generated.</p>`;
}

function leads() {
  const today=new Date(now).toDateString();
  const people=report.offers.filter(r=>new Date(r.offeredAt).toDateString()===today&&!r.purchasedAt);
  const events=new Map(people.map(r=>[r.leadId,[]]));
  for(const r of report.visits) if(events.has(r.leadId)) events.get(r.leadId).push(...r.events);
  const ranked=people.map(r=>({r,...leadRank({...r,events:events.get(r.leadId)})})).sort((a,b)=>b.points-a.points||b.r.offeredAt-a.r.offeredAt);
  return `<h2>Today’s leads</h2>
  <p class="note">First claims today, ${date(now)}, in your local time. Only unused offers appear. Priority is a rule of thumb, not a purchase probability.</p>
  ${ranked.length?table(['Email','Priority','Reason','Reminder'],ranked.map(({r,points,reasons})=>line(
    `<button class="link" data-email="${esc(r.email)}">${esc(r.email)}</button>`,
    `<b>${points} / 5</b>`,reasons,r.unsubscribed?'Opted out':r.consent?'Opted in':'No consent'))):empty('No unredeemed offers yet today.')}
  <p class="note">A code applied adds three points, or a checkout start adds two. Stating “today” adds two and “this week” adds one. A reminder requires separate consent.</p>`;
}
function history() {
  return `<div class="row">
  <h2>Visitor history</h2><input type="search" id="find" placeholder="Search by email" aria-label="Search by email" autocomplete="off">
  </div>
  <p class="note">All available visits for each email, in your local time. Anonymous visits stay separate.</p>
  <div class="browse"><div><div id="matches"></div><div id="pager"></div></div><div id="timeline"></div></div>`;
}
const actionNames=new Map(Object.entries({
  start:'Visit started',shown:'Question shown',answer:'Answer',result:'Result viewed',
  claim:'Code requested',email_preview:'Email preview',email_sent:'Email sent',email_failed:'Email failed',
  reminder_preview:'Reminder preview',reminder_sent:'Reminder sent',reminder_failed:'Reminder failed',
  checkout:'Checkout opened',apply:'Code applied',purchase:'Test ordered',activation:'Test activated',
  advisor:'Advisor call',system:'Sleep System ordered',unsubscribe:'Unsubscribed',code_rejected:'Code rejected',
}));
const byId=(r)=>r.email||r.id;
function search() {
  const visitors=new Map();
  for(const r of allRows) {
    const id=byId(r);
    if(!visitors.has(id)) visitors.set(id,[]);
    visitors.get(id).push(r);
  }
  const contacts=[...visitors.values()].sort((a,b)=>Number(!!b[0].email)-Number(!!a[0].email));
  let page=0,selected=0,filtered=contacts;
  const limit=8;
  function draw() {
    const start=page*limit;
    $('#matches').innerHTML=filtered.slice(start,start+limit).map((rows,i)=>{
      const first=rows.find(r=>r.first)||rows[0];
      return `<button class="person" data-person="${i}" aria-pressed="${i===selected}"><b>${esc(first.email||'Anonymous visit')}</b>
        <small>${date(rows[0].started)} · ${first.purchasedAt?'Purchased':first.offeredAt?'Claimed code':first.answers.length+' of 6 answered'}</small></button>`;
    }).join('')||empty('No matching visitors.');
    $('#pager').innerHTML=filtered.length>limit?`<div class="row"><button id="prev" ${page?'':'disabled'}>Previous</button><small>${page+1} / ${Math.ceil(filtered.length/limit)}</small><button id="next" ${start+limit>=filtered.length?'disabled':''}>Next</button></div>`:'';
    for(const [id,change] of [['#prev',-1],['#next',1]]) if($(id)) $(id).onclick=()=>{page+=change;selected=0;draw();};
    const entries=filtered[start+selected];
    $('#timeline').innerHTML=entries?timeline(entries):'';
    if(entries) $('#keyOnly').onchange=()=>$('#timeline').classList.toggle('only-key',$('#keyOnly').checked);
  }
  $('#matches').onclick=e=>{
    const button=e.target.closest('[data-person]');
    if(!button) return;
    selected=+button.dataset.person;
    draw();
    if(innerWidth<760) $('#timeline').scrollIntoView({block:'start'});
  };
  function find() {
    filtered=contacts.filter(entries=>(entries[0].email||'').includes($('#find').value.trim().toLowerCase()));
    page=0; selected=0; draw();
  }
  $('#find').oninput=find;
  draw();
}
function timeline(rows) {
  const first=rows.find(r=>r.first)||rows[0];
  const events=rows.slice().reverse().flatMap((r,index)=>r.events.map(e=>({...e,index,r}))).sort((a,b)=>a.at-b.at);
  return `<article class="box"><h3>${esc(first.email||'Anonymous visit')}</h3>
  <p class="fine">${origin(first)}</p>
  ${first.offeredAt?`<p>${first.arm==='random'?'Random':'Personalized'} · ${money(first.discount)} off · ${first.purchasedAt?money(first.paid)+' paid in test mode':'Unused'}</p>`:''}
  <div class="row"><small>${fmt(rows.length)} visit${rows.length===1?'':'s'} · ${fmt(events.length)} events</small><label><input type="checkbox" id="keyOnly"> Key events only</label></div>
  <ol>${events.map(e=>`<li class="${actionNames.has(e.type)?'core':'aux'}"><time>${when(e.at)}${rows.length>1?' · Visit '+(e.index+1):''}</time>
    <div><b>${esc(actionNames.get(e.type)||e.type)}</b> ${e.type==='start'?origin(e.r):esc(e.detail)}</div>
  </li>`).join('')}</ol></article>`;
}
$('#panel').onclick=e=>{
  const link=e.target.closest('[data-email]');
  if(!link) return;
  openTab(5);
  $('#find').value=link.dataset.email;
  $('#find').oninput();
  $('#find').focus();
};
for(const b of document.querySelectorAll('[data-mode]')) b.onclick=()=>switchMode(b.dataset.mode==='sample');
switchMode(location.hash!=='#test');
window.addEventListener('pagehide',()=>{ if(!demo) lock(); });
