import {question,PRICE,discount} from "./quiz.js";
import {DAY,PRICES} from "./analysis.js";

// Fake visitors only. No code here sends email or writes anything to the API.
export function synthetic(now,n=3600) {
  let seed=223466;
  const rand=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296);
  const choice=()=>Math.floor(rand()*4);
  const sources=[
    ["Instagram","Cooler nights","Reel 04"],
    ["Instagram","Cooler nights","Reel 07"],
    ["Google","Home sleep test","Search 01"],
    ["TikTok","Couples","Video 03"],
    ["Direct","",""]
  ];
  return Array.from({length:n},(_,i)=>{
    const [source,campaign,ad]=sources[Math.floor(rand()*sources.length)];
    const id="sample-"+(i+1001);
    const started=now-Math.floor(rand()*(30*DAY-120000))-120000;
    const r={id,started,source,campaign,ad,answers:[],events:[]};
    let t=started;
    const log=(type,detail)=>r.events.push({type,at:t,detail});
    log("start",source);
    for(let q=0;q<6;q++) {
      const item=question(q,r.answers);
      log("shown","Q"+(q+1)+" · "+item.title);
      if(rand()<[.04,.05,.03,.08,.04,.025][q]) return r;
      const a=choice();
      t+=Math.round((2+rand()*7)*1000);
      r.answers.push(a);
      log("answer","Q"+(q+1)+" · "+item.options[a]);
    }
    log("result");
    if(rand()<.27) return r;
    t+=12000;
    r.email=id+"@example.invalid"; r.first=true; r.leadId=id; r.consent=rand()<.72;
    r.arm=rand()<.5?"random":"personalized";
    r.discount=r.arm==="random"?PRICES[Math.floor(rand()*3)]:discount(r.answers);
    r.offeredAt=t; r.code="DEMO-"+i.toString().padStart(4,"0");
    log("claim","$"+r.discount+" off");
    log("email_preview");
    const buy=rand()<[.36,.24,.13,.06][r.answers[5]]+(r.discount-4)*.013+(r.answers[3]===2?.045:0);
    const plannedPurchase=t+Math.floor(rand()**3*5*DAY)+65000;
    if(r.consent && t+2*DAY<=now && (!buy || plannedPurchase>t+2*DAY)){
      t+=2*DAY;
      r.remindedAt=t;
      log("reminder_preview");
    }
    if(!buy && rand()<.63) return r;
    t=buy ? plannedPurchase-52000 : t+12000;
    if(t>now) return r;
    log("checkout");
    if(!buy && rand()<.44) return r;
    t+=14000;
    if(t>now) return r;
    log("apply");
    if(!buy || plannedPurchase>now) return r;
    t=plannedPurchase; r.purchasedAt=t; r.paid=PRICE-r.discount;
    log("purchase","$"+r.paid);
    t+=Math.round((3+rand()*4)*DAY);
    if(t>now || rand()<.13) return r;
    r.activatedAt=t; log("activation");
    t+=Math.round((1+rand()*2)*DAY);
    if(t>now || rand()<.27) return r;
    r.advisorAt=t; log("advisor");
    t+=Math.round((1+rand()*3)*DAY);
    if(t>now || rand()<.76) return r;
    r.systemAt=t; r.systemPaid=2195; log("system","$2,195");
    return r;
  });
}
