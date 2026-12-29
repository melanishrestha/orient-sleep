import test from 'node:test';
import assert from 'node:assert/strict';
import {compareGroups, DAY, WEEK, purchasedInWeek, sample, proportion, questionSteps, leadRank, stats} from '../public/analysis.js';
import {synthetic} from '../public/synthetic.js';
import {question,discount} from '../public/quiz.js';

const now=Date.UTC(2026,9,28,12), first=now-8*DAY;
const row={id:'a',leadId:'a',email:'a@example.invalid',started:first-120000,offeredAt:first,events:[],
  arm:'random',first:true,discount:4,purchasedAt:first+DAY,paid:21,answers:[1,1,1,1,1,1]};

test('first offer and answer persist, repeat visits never inflate the buyer count',()=>{
  const repeat={...row,id:'b',first:false,offeredAt:first+DAY,answers:[2,2,2,2,2,2]};
  const report=sample([repeat,row],now);
  assert.equal(report.visits.length,2);
  assert.equal(report.offers.length,1);
  assert.equal(report.soon.length,1);
  assert.equal(report.later.length,0);
  assert.equal(stats(report.mature).revenue,21);
});

test('enforce fixed cohort, seven complete days, and one random-arm order per claimant',()=>{
  const r=sample([row,
    {...row,leadId:'old',started:now-30*DAY-1},
    {...row,leadId:'new',started:now-DAY,offeredAt:now-DAY},
    {...row,leadId:'edge',started:now-WEEK,offeredAt:now-WEEK,purchasedAt:now},
    {...row,leadId:'personalized',arm:'personalized'}],now);
  assert.equal(r.offers.length,4);
  assert.equal(r.mature.length,3);
  assert.equal(r.random.length,2);
  assert.equal(stats(r.random).k,1);
  assert.ok(purchasedInWeek({...row,purchasedAt:first+WEEK-1}));
  assert.ok(!purchasedInWeek({...row,purchasedAt:first-1}));
});

test('no arbitrary latest-event cap or count of leads as orders',()=>{
  const rows=Array.from({length:5500},(_,i)=>({...row,leadId:String(i),purchasedAt:i<400?first+1:null}));
  const r=sample(rows,now);
  assert.equal(r.random.length,5500);
  assert.equal(stats(r.random).k,400);
});

test('standardization prevents uneven randomized price mix from shifting equal propensities',()=>{
  const group=(n,disc,part)=>Array.from({length:n},(_,i)=>({...row,discount:disc,purchasedAt:i<n*part?first+1:null}));
  const a=[...group(10,2,0),...group(10,4,.5),...group(100,6,1)];
  const b=[...group(100,2,0),...group(10,4,.5),...group(10,6,1)];
  const fit=compareGroups(a,b);
  assert.ok(stats(a).rate.p>stats(b).rate.p);
  assert.equal(fit.gap,0);
  assert.ok(fit.low<0&&fit.high>0);
  assert.ok(compareGroups(a.slice(1),b).gap===undefined);
  assert.equal(proportion(0,0),null);
  assert.ok(proportion(0,100).high>0);
  assert.ok(proportion(100,100).low<1);
});

test('one visit per viewed step, revisits deduplicated, recent departures remain pending',()=>{
  const shown={type:'shown',detail:'Q1 · Hello',at:now-DAY};
  const stalled={...row,answers:[],events:[shown,shown]};
  const active={...row,answers:[],events:[{...shown,at:now-10000}]};
  const corrected={...row,answers:[0],events:[shown,{type:'answer',detail:'Q2 · A',at:now-DAY}]};
  const [one,two]=questionSteps([stalled,active,corrected],2,now);
  assert.deepEqual(one,{viewed:3,answered:1,dropped:1,pending:1});
  assert.deepEqual(two,{viewed:1,answered:1,dropped:0,pending:0});
});

test('priority is bounded, no symptoms in the score',()=>{
  const events=[{type:'checkout'},{type:'apply'},{type:'apply'}];
  assert.equal(leadRank({...row,events,answers:[0,0,0,0,0,0]}).points,5);
  assert.equal(leadRank({...row,events,answers:[3,3,3,3,3,0]}).points,5);
  assert.equal(leadRank({...row,answers:[0,0,0,0,0,3]}).points,0);
});

test('simulated visitors are isolated, internally consistent, and cover every branch',()=>{
  const data=synthetic(now),s=sample(data,now);
  assert.equal(data.length,s.visits.length);
  assert.ok(data.every(r=>!r.email||r.email.endsWith('@example.invalid')));
  assert.ok(s.offers.every(r=>r.arm==='random'||r.discount===discount(r.answers)));
  assert.ok(s.offers.every(r=>!r.purchasedAt||r.paid+r.discount===25));
  assert.ok(s.offers.every(r=>!r.remindedAt||r.remindedAt-r.offeredAt>=2*DAY));
  assert.ok(s.offers.every(r=>!r.remindedAt||!r.purchasedAt||r.purchasedAt>=r.remindedAt));
  assert.ok(data.every(r=>r.events.every((e,i,arr)=>e.at<=now && (!i||arr[i-1].at<=e.at))));
  assert.equal(new Set(s.random.map(r=>question(1,r.answers).key)).size,4);
  assert.notEqual(s.delta.gap,undefined);
  assert.equal(s.soon.length+s.later.length,s.random.length);
});
