export const DAY=86_400_000, WEEK=7*DAY;
export const PRICES=[2,4,6];

export function proportion(k,n) {
  if (!n) return null;
  // Wilson score limits also work for zero orders or 100% conversion.
  const z=1.95996398454,z2=z*z,p=k/n;
  const mid=(k+z2/2)/(n+z2);
  const half=z*Math.sqrt(n*p*(1-p)+z2/4)/(n+z2);
  return {p,low:Math.max(0,mid-half),high:Math.min(1,mid+half)};
}

export function uniqueOffers(rows) {
  const first=new Map();
  for(const r of rows) {
    if(!r.offeredAt || r.first===false || !r.arm || !(r.leadId||r.email)) continue;
    const key=r.leadId || r.email.trim().toLowerCase();
    const existing=first.get(key);
    if(!existing || existing.offeredAt>r.offeredAt) first.set(key,r);
  }
  return [...first.values()];
}

export function purchasedInWeek(r) {
  return !!r.offeredAt && !!r.purchasedAt && r.purchasedAt>=r.offeredAt && r.purchasedAt<r.offeredAt+WEEK;
}
export function stats(rows) {
  const n=rows.length;
  let k=0,revenue=0;
  for(const r of rows) if(purchasedInWeek(r)) {
    k++;
    revenue+=r.paid||0;
  }
  return {n,k,revenue,rate:proportion(k,n)};
}

// Standardize both groups to the same, equally weighted discount distribution.
// Recover variances from independent Wilson intervals (MOVER). No pooling of missing cells.
export function compareGroups(a,b) {
  const stratify=group=>PRICES.map(d=>stats(group.filter(r=>r.discount===d)));
  const left=stratify(a),right=stratify(b);
  const cells=[...left,...right];
  if(cells.some(s=>s.n<10)) return {left,right};
  const mean=ss=>ss.reduce((v,s)=>v+s.rate.p/ss.length,0);
  const gap=mean(left)-mean(right);
  const radius=below=>Math.hypot(...cells.map(({rate:r},i)=>
    ((i<left.length)===below ? r.p-r.low : r.high-r.p)/left.length));
  return {left,right,a:mean(left),b:mean(right),gap,low:gap-radius(true),high:gap+radius(false)};
}

export function sample(rows,now) {
  const visits=rows.filter(r=>r.started>=now-30*DAY && r.started<=now);
  const offers=uniqueOffers(visits);
  const mature=offers.filter(r=>r.offeredAt<=now-WEEK);
  const random=mature.filter(r=>r.arm==="random");
  const personal=mature.filter(r=>r.arm==="personalized");
  const soon=random.filter(r=>[0,1].includes(r.answers[5]));
  const later=random.filter(r=>[2,3].includes(r.answers[5]));
  return {visits,offers,mature,random,personal,soon,later,delta:compareGroups(soon,later)};
}

export function questionSteps(rows,count,now) {
  return Array.from({length:count},(_,q)=>{
    let viewed=0,answered=0,dropped=0;
    for(const r of rows) {
      const relevant=kind=>r.events.some(e=>e.type===kind && e.detail?.startsWith('Q'+(q+1)+' ·'));
      const answeredBefore=relevant('answer') || r.answers[q]!==undefined;
      if(answeredBefore || relevant('shown')) {
        viewed++;
        if(answeredBefore) answered++;
        else if((r.events.at(-1)?.at??r.started)<=now-30*60*1000) dropped++;
      }
    }
    return {viewed,answered,dropped,pending:viewed-answered-dropped};
  });
}

export function leadRank(r) {
  let points=0;
  const reasons=[];
  if(r.events.some(e=>e.type==="apply")) {points+=3; reasons.push("Applied code");}
  else if(r.events.some(e=>e.type==="checkout")) {points+=2; reasons.push("Started checkout");}
  if(r.answers[5]===0) {points+=2; reasons.push("Ready today");}
  else if(r.answers[5]===1) {points++; reasons.push("Ready this week");}
  return {points,reasons:reasons.length ? reasons.join(" · ") : "Requested a code"};
}
