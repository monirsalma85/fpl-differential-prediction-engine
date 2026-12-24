// FPL Differential Predictions — SEPARATE experimental site (predict.fpldiff.workers.dev).
// Model logic adapted from the main FPL Differential engine so numbers stay consistent.
// Official FPL data for the model; Premier League public data for head-to-head
// history DISPLAY ONLY (never weighted in Dixon-Coles/xP). No ML, no Elo.
const FPL = "https://fantasy.premierleague.com/api";
/*MODEL-START*/
const MODEL_VERSION="baseline-v2-integrity";
const num=(v,d=0)=>{const n=parseFloat(v);return isFinite(n)?n:d;};
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const r2=v=>Math.round(v*100)/100;
const money=v=>Math.round(v)/10;

/* Integrity helpers (Antigravity review fixes):
   - Only finished fixtures may feed strengths/calibration/backtest; a live
     in-progress score is display data, never model input.
   - Exact Poisson floor expectations for goals-conceded / saves points. */
function isFinishedFixture(f){
  return !!(f&&f.finished===true&&f.team_h_score!=null&&f.team_a_score!=null);
}
function poissonFloorExpectation(lambda,divisor){
  if(!(lambda>0))return 0;
  if(divisor===2)return lambda/2-(1-Math.exp(-2*lambda))/4; // E[floor(X/2)]
  let s=0;for(let k=divisor;k<=80;k++)s+=Math.floor(k/divisor)*poissonPmf(k,lambda);
  return s;
}
function xpZero(fx,newsImpact){
  return {xp:0,breakdown:{appearance:0,goals:0,assists:0,setPieces:0,
    cleanSheet:0,defcon:0,saves:0,bonus:0,other:0},
    start:0,pSub:0,pPlay:0,p60:0,mins:0,ceiling:0,floor:0,risk:100,
    newsImpact:newsImpact||null,fx};
}


function startProb(p, recent, gwPlayed){
  let base = gwPlayed>0 ? p.starts/Math.max(1,gwPlayed) : 0.8;
  if(recent && recent.length){
    const last5 = recent.slice(-5);
    const starts = last5.filter(h=>h.starts>0).length/last5.length;
    const mins = last5.reduce((s,h)=>s+h.minutes,0)/(last5.length*90);
    base = 0.5*base + 0.3*starts + 0.2*clamp(mins,0,1);
    // benched last match after starting run = rotation warning
    const last = last5[last5.length-1];
    if(last && last.minutes>0 && last.minutes<30 && last.starts===0) base -= 0.10;
    if(last && last.minutes===0) base -= 0.16;
  }
  // chance_of_playing is applied in minutesProbs to start AND sub chances.
  return clamp(base,0.02,0.99);
}

function minutesProbs(p,recent,gwPlayed,gwOffset=0){
  let spRaw=startProb(p,recent,gwPlayed);
  // Verified press/news impact (rest/rotation/doubt/return): modest start
  // adjustment, decaying over later GWs. Sub chance rises as start falls.
  const nf=p.newsImpact&&isFinite(p.newsImpact.factor)?clamp(p.newsImpact.factor,0.2,1.08):1;
  const newsFactor=nf<1?1-(1-nf)*Math.pow(0.85,gwOffset):1+(nf-1)*Math.pow(0.6,gwOffset);
  spRaw=clamp(spRaw*newsFactor,0.01,0.99);
  // No minutes all season: do not invent a regular starter/sub.
  if(num(p.minutes)===0&&gwPlayed>=3)spRaw=Math.min(spRaw,0.08);
  let cf=p.chance_of_playing_next_round!=null?clamp(num(p.chance_of_playing_next_round)/100,0,1):1;
  if(p.status==="u")cf=0;
  else if(p.status==="i"||p.status==="s")cf=gwOffset===0?0:(gwOffset===1?0.45:0.75);
  else if(p.status==="d"&&p.chance_of_playing_next_round==null)cf=0.6;
  // chance_of_playing_next_round is for next GW only; decay its effect later.
  if(gwOffset>0&&p.status!=="i"&&p.status!=="s"&&p.status!=="u")
    cf=1-(1-cf)*Math.pow(0.55,gwOffset);
  const sp=clamp(spRaw*cf,0,0.99);
  let pSub=clamp((1-spRaw)*0.55*cf,0,0.95);
  if(num(p.minutes)===0&&gwPlayed>=3)pSub=Math.min(pSub,0.12*cf);
  // Availability is a single gate: total play can never exceed cf (no double count).
  const pPlay=clamp(Math.min(cf,sp+pSub),0,0.99);
  const p60=clamp(Math.min(pPlay,sp*0.92+pSub*0.07),0,0.98);
  return {spRaw,cf,sp,pSub,pPlay,p60,newsFactor:r2(newsFactor)};
}
function expectedMinutes(p,mp){
  /* Single minutes assumption for xP and goal/assist probabilities:
     start chance x player's own minutes-per-start + sub chance x 16.
     (Previously goal/assist used a fixed 82 minutes per start.) */
  /* minsPerStart includes sub minutes (no history wired yet): cap at 90
     and cap expected minutes at 90 as sanity bounds. */
  const minsPerStart=p.starts>0?clamp(p.minutes/p.starts,45,90):75;
  return clamp(mp.sp*minsPerStart+mp.pSub*16,0,90);
}
function xpFor(p, fixturesByTeam, teams, gw, recent, gwPlayed, lang, gwOffset=0, model=null){
  const fxs = (fixturesByTeam[p.team]||[]).filter(f=>f.event===gw);
  if(!fxs.length) return xpZero("—",p.newsImpact||null);
  const mp=minutesProbs(p,recent,gwPlayed,gwOffset); const sp=mp.sp;
  const expMins = expectedMinutes(p,mp);
  const p60 = mp.p60;
  const pPlay = mp.pPlay;
  if((p.status==="i"||p.status==="s"||p.status==="u")&&gwOffset===0) return xpZero(fxLabel(fxs[0],p,teams,lang),p.newsImpact||null);
  const nineties = Math.max(p.minutes/90,0.1);
  // shrunk per-90 rates (prior games by position)
  const prior = {1:2,2:6,3:3,4:3}[p.element_type];
  const priorXg = {1:0.01,2:0.08,3:0.22,4:0.42}[p.element_type];
  const priorXa = {1:0.01,2:0.08,3:0.20,4:0.16}[p.element_type];
  const xg90 = (num(p.expected_goals)+priorXg*prior)/(nineties+prior);
  const xa90 = (num(p.expected_assists)+priorXa*prior)/(nineties+prior);
  const played90=num(p.minutes)/90;
  // Shrink xGC to league average; zero minutes must not mean xGC=0 / certain CS.
  const xgc90 = (num(p.expected_goals_conceded)+1.35*4)/(played90+4);
  const def90 = played90>0?(num(p.defensive_contribution)+8*2)/(played90+2):0;
  const bonus90 = played90>0?(num(p.bonus)+0.4)/(nineties+4):0;
  const saves90 = (num(p.saves)+2.8*4)/(played90+4); // shrunk: prior 4x90 @2.8 saves/90
  let total=0;
  const bd={appearance:0,goals:0,assists:0,setPieces:0,cleanSheet:0,defcon:0,saves:0,bonus:0,other:0};
  for(const f of fxs){
    const home = f.team_h===p.team;
    const fdr = home?f.team_h_difficulty:f.team_a_difficulty;
    const opp=teams[home?f.team_a:f.team_h]||{};
    const own=teams[p.team]||{};
    const attTeam=clamp(1+((opp.ga90||1.35)-1.35)*0.16+((own.gf90||1.35)-1.35)*0.05,0.78,1.28);
    const defTeam=clamp(1+((opp.gf90||1.35)-1.35)*0.16,0.8,1.25);
    // Dixon-Coles team strengths replace FDR in xP when model supplied (FDR stays display-only).
    let attF = ({1:1.22,2:1.12,3:1.0,4:0.87,5:0.74}[fdr]||1) * (home?1.05:0.96) * attTeam;
    let defF = ({1:0.72,2:0.84,3:1.0,4:1.16,5:1.32}[fdr]||1) * (home?0.94:1.05) * defTeam;
    let lamOwn=null,lamOpp=null;
    if(model&&model.strengths&&model.strengths[p.team]){
      const oppId=home?f.team_a:f.team_h, ha=model.homeAdv||1.12;
      const ownS=model.strengths[p.team], oppS=model.strengths[oppId]||{att:1,weak:1};
      lamOwn=clamp(1.35*ownS.att*oppS.weak*(home?ha:1/ha),0.15,4.5);
      lamOpp=clamp(1.35*oppS.att*ownS.weak*(home?1/ha:ha),0.15,4.5);
      attF=clamp(lamOwn/1.35,0.45,2.2); defF=clamp(lamOpp/1.35,0.45,2.2);
    }
    const mf = clamp(expMins/90,0,1);
    let xp = pPlay*1 + p60*1; // appearance
    bd.appearance+=pPlay+p60;
    const goalPts = {1:10,2:6,3:5,4:4}[p.element_type];
    // Allocate team goals by xG/xA share, capped so squad sum cannot exceed team lambda.
    const share=model&&model.shares?model.shares[p.id]:null;
    const expGoals=share&&lamOwn!=null?Math.min(xg90*attF*mf,lamOwn*share.xg*1.2):xg90*attF*mf;
    const expAssists=share&&lamOwn!=null?Math.min(xa90*attF*mf,lamOwn*0.78*share.xa*1.2):xa90*attF*mf;
    xp += expGoals*goalPts; bd.goals+=expGoals*goalPts;
    xp += expAssists*3; bd.assists+=expAssists*3;
    if(p.penalties_order===1){xp += 0.14*attF*mf;bd.setPieces+=0.14*attF*mf;} // penalty duty premium (already partly in xG)
    if(p.corners_and_indirect_freekicks_order===1){xp += 0.08*mf;bd.setPieces+=0.08*mf;}
    if(p.direct_freekicks_order===1){xp += 0.05*mf;bd.setPieces+=0.05*mf;}
    const lambda = lamOpp!=null?clamp(0.65*lamOpp+0.35*(0.55*xgc90+0.6),0.3,3.4):clamp((0.55*xgc90+0.6)*defF,0.45,3.2);
    const csProb = Math.exp(-lambda)*p60;
    const csPts = {1:4,2:4,3:1,4:0}[p.element_type];
    xp += csProb*csPts; bd.cleanSheet+=csProb*csPts;
    if(p.element_type<=2){const gc=poissonFloorExpectation(lambda*mf,2);xp-=gc;bd.other-=gc;} // exact E[floor(GC/2)], exposure=mf
    const thr = p.element_type===2?10:12;
    if(p.element_type>1){
      const defProb = 1/(1+Math.exp(-(def90-thr)/2.6));
      xp += defProb*2*p60*0.75; bd.defcon+=defProb*2*p60*0.75;
    }
    if(p.element_type===1){const sv=poissonFloorExpectation(saves90*mf,3);xp+=sv;bd.saves+=sv;} // exact E[floor(saves/3)]
    xp += bonus90*mf*0.85; bd.bonus+=bonus90*mf*0.85;
    const formAdj=clamp(num(p.form)-num(p.points_per_game),-2,3)*0.04*mf;
    xp += formAdj; bd.other+=formAdj;
    xp -= 0.08*mf; bd.other-=0.08*mf; // cards/fouls drag
    total += xp;
  }
  total *= 0.98;
  const xpOut=r2(clamp(total,0,14*Math.max(1,fxs.length))); // DGW cap scales
  // Ceiling/floor/risk (V2): volatility from goal/assist/CS variance + minutes risk.
  const goalPtsV={1:10,2:6,3:5,4:4}[p.element_type];
  const mfV=clamp(expMins/90,0,1);
  const vol=Math.sqrt(Math.max(0,(xg90*goalPtsV*goalPtsV+xa90*9)*mfV))+ (1-pPlay)*1.2;
  const ceiling=r2(clamp(xpOut+1.3*vol,0,22*Math.max(1,fxs.length)));
  const floor=r2(Math.max(0,xpOut-0.85*vol));
  const risk=Math.round(clamp((1-sp)*55+(1-mp.cf)*35+(mp.newsFactor<1?(1-mp.newsFactor)*45:0)+(expMins<60?12:0)+(num(p.minutes)===0?18:0),0,100));
  const breakdown={};for(const k in bd)breakdown[k]=r2(bd[k]*0.98);
  return {xp:xpOut, breakdown, start:r2(sp), pSub:r2(mp.pSub), pPlay:r2(pPlay), p60:r2(p60), mins:Math.round(expMins), ceiling, floor, risk,
    newsImpact:p.newsImpact||null,
    fx:fxs.map(f=>fxLabel(f,p,teams,lang)).join(" + ")};
}
function fxLabel(f,p,teams,lang){
  const home=f.team_h===p.team; const opp=teams[home?f.team_a:f.team_h];
  const vs=lang==="en"?(home?"vs ":"at "):(home?"ضد ":"عند ");
  return vs+(opp?opp.short_name:"?")+" (FDR "+(home?f.team_h_difficulty:f.team_a_difficulty)+")";
}


function setPiecesOf(p){return {penalties:p.penalties_order||null,
  corners:p.corners_and_indirect_freekicks_order||null,
  directFk:p.direct_freekicks_order||null};}

/* ---- Prediction engine V2: match model + walk-forward backtest ----
   Official FPL data only: team/player xG, xA, xGC (Opta via FPL) and
   fixture scores. Backtest is walk-forward by gameweek: each GW is
   predicted from earlier GWs only (no leakage), and its grid search
   calibrates shrinkage + home advantage used by matchPrediction. */
const LEAGUE_XG=1.35;
function poissonPmf(k,lambda){let f=1;for(let i=2;i<=k;i++)f*=i;
  return Math.exp(-lambda)*Math.pow(lambda,k)/f;}
function dcTau(h,a,lh,la,rho){
  if(h===0&&a===0)return 1-lh*la*rho;
  if(h===0&&a===1)return 1+lh*rho;
  if(h===1&&a===0)return 1+la*rho;
  if(h===1&&a===1)return 1-rho;
  return 1;
}
function matchProbsRaw(lh,la,rho=0){
  /* Precompute the 9+9 Poisson pmfs once: recomputing exp/pow for all
     81 cells twice made cold calibration (192 backtest runs) a CPU
     burst that could kill a cold-isolate analysis. Same values, same
     summation order, identical results. */
  const ph=[],pa=[];
  for(let k=0;k<=8;k++){ph.push(poissonPmf(k,lh));pa.push(poissonPmf(k,la));}
  let home=0,draw=0,away=0,btts=0,over15=0,over25=0,over35=0,best={h:1,a:1,p:0},norm=0;
  for(let h=0;h<=8;h++)for(let a=0;a<=8;a++)norm+=Math.max(0,dcTau(h,a,lh,la,rho))*ph[h]*pa[a];
  for(let h=0;h<=8;h++)for(let a=0;a<=8;a++){
    const pr=Math.max(0,dcTau(h,a,lh,la,rho))*ph[h]*pa[a]/(norm||1);
    if(h>a)home+=pr;else if(h===a)draw+=pr;else away+=pr;
    if(h>0&&a>0)btts+=pr; if(h+a>=2)over15+=pr; if(h+a>=3)over25+=pr; if(h+a>=4)over35+=pr;
    if(pr>best.p)best={h,a,p:pr};
  }
  return {home,draw,away,btts,over15,over25,over35,
    score:best.h+"-"+best.a,scoreProb:best.p};
}
function matchProbs(lh,la,rho=0){ // display/API rounding only
  const p=matchProbsRaw(lh,la,rho);
  return {home:r2(p.home),draw:r2(p.draw),away:r2(p.away),btts:r2(p.btts),
    over15:r2(p.over15),over25:r2(p.over25),over35:r2(p.over35),
    score:p.score,scoreProb:r2(p.scoreProb)};
}
function backtestMatches(fixtures){
  const finished=(fixtures||[]).filter(f=>f.event&&isFinishedFixture(f))
    .slice().sort((a,b)=>a.event-b.event||a.id-b.id);
  const run=(shrink,homeAdv,rho=0,decay=0.94)=>{
    const gf={},ga={},played={};let n=0,mae=0,bias=0,csBrier=0,csN=0,acc=0,ll=0,rps=0;
    let i=0;
    while(i<finished.length){
      const gw=finished[i].event;const batch=[];
      while(i<finished.length&&finished[i].event===gw)batch.push(finished[i++]);
      for(const f of batch){
        if((played[f.team_h]||0)<2.5||(played[f.team_a]||0)<2.5)continue;
        const att=t=>clamp(((gf[t]||0)+LEAGUE_XG*shrink)/((played[t]||0)+shrink)/LEAGUE_XG,0.45,1.9);
        const weak=t=>clamp(((ga[t]||0)+LEAGUE_XG*shrink)/((played[t]||0)+shrink)/LEAGUE_XG,0.45,1.9);
        const lh=clamp(LEAGUE_XG*att(f.team_h)*weak(f.team_a)*homeAdv,0.15,4.5);
        const la=clamp(LEAGUE_XG*att(f.team_a)*weak(f.team_h)/homeAdv,0.15,4.5);
        const pr=matchProbsRaw(lh,la,rho); // raw probs for scoring, never rounded
        n++;mae+=Math.abs(lh-f.team_h_score)+Math.abs(la-f.team_a_score);
        bias+=(lh-f.team_h_score)+(la-f.team_a_score);
        const csH=Math.exp(-la),csA=Math.exp(-lh);
        csBrier+=Math.pow(csH-(f.team_a_score===0?1:0),2)+Math.pow(csA-(f.team_h_score===0?1:0),2);csN+=2;
        const pick=pr.home>=pr.draw&&pr.home>=pr.away?"h":(pr.away>=pr.draw?"a":"d");
        const actual=f.team_h_score>f.team_a_score?"h":(f.team_h_score<f.team_a_score?"a":"d");
        if(pick===actual)acc++;
        ll+=-Math.log(Math.max(1e-9,actual==="h"?pr.home:actual==="a"?pr.away:pr.draw));
        const cumP=[pr.home,pr.home+pr.draw],cumA=[actual==="h"?1:0,actual==="a"?0:1];
        rps+=0.5*(Math.pow(cumP[0]-cumA[0],2)+Math.pow(cumP[1]-cumA[1],2));
      }
      // recency decay before adding this GW (recent matches weigh more)
      for(const t of Object.keys(played)){gf[t]*=decay;ga[t]*=decay;played[t]*=decay;}
      for(const f of batch){ // update only after whole GW predicted
        gf[f.team_h]=(gf[f.team_h]||0)+f.team_h_score;ga[f.team_h]=(ga[f.team_h]||0)+f.team_a_score;played[f.team_h]=(played[f.team_h]||0)+1;
        gf[f.team_a]=(gf[f.team_a]||0)+f.team_a_score;ga[f.team_a]=(ga[f.team_a]||0)+f.team_h_score;played[f.team_a]=(played[f.team_a]||0)+1;
      }
    }
    return {matches:n,goalMae:n?r2(mae/(2*n)):null,lambdaBias:n?r2(bias/(2*n)):null,
      csBrier:csN?r2(csBrier/csN*100)/100:null,outcomeAcc:n?r2(acc/n):null,
      logLoss:n?Math.round(ll/n*1000)/1000:null,rps:n?Math.round(rps/n*1000)/1000:null,
      logLossRaw:n?ll/n:null,rpsRaw:n?rps/n:null,shrink,homeAdv,rho,decay};
  };
  let best=null,old=null;
  for(const shrink of [2,4,6,10])for(const homeAdv of [1,1.06,1.12,1.18])for(const decay of [1,0.94,0.88]){
    const r0=run(shrink,homeAdv,0,decay);
    if(r0.matches&&(!old||r0.logLossRaw<old.logLossRaw))old=r0;
    for(const rho of [-0.16,-0.1,-0.05,0]){
      const r=rho===0?r0:run(shrink,homeAdv,rho,decay);
      if(r.matches&&(!best||r.logLossRaw<best.logLossRaw))best=r;
    }
  }
  if(!best)return {matches:0,goalMae:null,lambdaBias:null,csBrier:null,outcomeAcc:null,logLoss:null,rps:null,shrink:6,homeAdv:1.12,rho:0,adopted:false};
  // Adopt Dixon-Coles only if it beats plain Poisson on log loss AND RPS.
  const adopted=!!(old&&best.rho!==0&&best.logLossRaw<old.logLossRaw&&best.rpsRaw<=old.rpsRaw);
  // When DC is rejected, params/metrics must be Poisson's, not the rejected DC's.
  const chosen=adopted?best:(old||best);
  return {...chosen,rho:adopted?best.rho:0,adopted,
    oldLogLoss:old?old.logLoss:null,oldRps:old?old.rps:null,oldGoalMae:old?old.goalMae:null,
    dcLogLoss:best.logLoss,dcRps:best.rps,model:adopted?"dixon-coles":"poisson"};
}
function allFixtures(core){
  const seen=new Set(),out=[];
  Object.values(core.fixturesByTeam).flat().forEach(f=>{
    if(!seen.has(f.id)){seen.add(f.id);out.push(f);}});
  return out;
}
let _calibMemo={key:null,value:null};
function calibration(core){
  if(core._calib)return core._calib;
  /* Calibration only changes when finished scores change, but core is
     rebuilt every 5 minutes and the grid backtest is the heaviest CPU
     in a cold analysis. Reuse it across cores in this isolate. */
  const fixtures=allFixtures(core);
  /* Fingerprint every finished fixture id+score: aggregate counts alone
     could collide when results change but totals stay the same. */
  const key=fixtures.filter(f=>f.event&&isFinishedFixture(f))
    .sort((a,b)=>a.id-b.id)
    .map(f=>f.id+":"+f.team_h_score+"-"+f.team_a_score).join("|");
  if(_calibMemo.key===key&&_calibMemo.value)return core._calib=_calibMemo.value;
  const value=backtestMatches(fixtures);
  _calibMemo={key,value};
  return core._calib=value;
}
function teamStrengths(core){
  if(core._strengths)return core._strengths;
  const cal=calibration(core),shrink=cal.shrink||6;
  const played={},xg={},gkXgc={};
  Object.values(core.players).forEach(pl=>{
    xg[pl.team]=(xg[pl.team]||0)+num(pl.expected_goals);
    if(pl.element_type===1&&num(pl.minutes)>300){
      const rate=num(pl.expected_goals_conceded)/(num(pl.minutes)/90);
      if(!gkXgc[pl.team]||num(pl.minutes)>gkXgc[pl.team].mins)gkXgc[pl.team]={rate,mins:num(pl.minutes)};
    }
  });
  const maxGw=Math.max(1,...allFixtures(core).filter(isFinishedFixture).map(f=>f.event||1));
  allFixtures(core).forEach(f=>{if(!isFinishedFixture(f))return;
    const w=Math.pow(cal.decay||0.94,Math.max(0,maxGw-(f.event||maxGw)));
    played[f.team_h]=(played[f.team_h]||0)+w;played[f.team_a]=(played[f.team_a]||0)+w;});
  const out={};
  Object.values(core.teams).forEach(t=>{
    const n=Math.max(1,played[t.id]||core.gwPlayed||1);
    const xgPer=(xg[t.id]||0)/n;
    const attRaw=0.6*xgPer+0.4*(t.gf90||LEAGUE_XG);
    const xgaPer=gkXgc[t.id]?gkXgc[t.id].rate:(t.ga90||LEAGUE_XG);
    const weakRaw=0.6*xgaPer+0.4*(t.ga90||LEAGUE_XG);
    out[t.id]={
      att:clamp((attRaw*n+LEAGUE_XG*shrink)/(n+shrink)/LEAGUE_XG,0.45,1.9),
      weak:clamp((weakRaw*n+LEAGUE_XG*shrink)/(n+shrink)/LEAGUE_XG,0.45,1.9),
      xgPer:r2(xgPer),xgaPer:r2(xgaPer)};
  });
  core._strengths=out;return out;
}
function scorerProbs(core,teamId,lambda){
  const gwPlayed=core.gwPlayed||16;
  return Object.values(core.players).filter(pl=>pl.team===teamId&&pl.status!=="u")
    .map(pl=>{
      const mp=minutesProbs(pl,null,gwPlayed,0);
      const nineties=Math.max(num(pl.minutes)/90,0.1);
      const prior={1:2,2:6,3:3,4:3}[pl.element_type];
      const priorXg={1:0.01,2:0.08,3:0.22,4:0.42}[pl.element_type];
      const priorXa={1:0.01,2:0.08,3:0.20,4:0.16}[pl.element_type];
      const xg90=(num(pl.expected_goals)+priorXg*prior)/(nineties+prior);
      const xa90=(num(pl.expected_assists)+priorXa*prior)/(nineties+prior);
      const mf=clamp(expectedMinutes(pl,mp)/90,0,1);
      const teamF=clamp(lambda/LEAGUE_XG,0.5,1.8);
      return {id:pl.id,name:pl.web_name,photo:pl.photo||"",
        goal:r2(1-Math.exp(-xg90*mf*teamF)),
        assist:r2(1-Math.exp(-xa90*mf*teamF))};
    }).sort((a,b)=>b.goal-a.goal).slice(0,3);
}
function matchPrediction(core,f){
  const st=teamStrengths(core),cal=calibration(core),homeAdv=cal.homeAdv||1.12;
  const lh=clamp(LEAGUE_XG*st[f.team_h].att*st[f.team_a].weak*homeAdv,0.15,4.5);
  const la=clamp(LEAGUE_XG*st[f.team_a].att*st[f.team_h].weak/homeAdv,0.15,4.5);
  return {xgH:r2(lh),xgA:r2(la),csH:r2(Math.exp(-la)),csA:r2(Math.exp(-lh)),
    ...matchProbs(lh,la,cal.rho||0),model:cal.model||"poisson",rho:cal.rho||0,
    scorersH:scorerProbs(core,f.team_h,lh),scorersA:scorerProbs(core,f.team_a,la)};
}


function playerShares(core){
  if(core._shares)return core._shares;
  const totXg={},totXa={};
  Object.values(core.players).forEach(pl=>{totXg[pl.team]=(totXg[pl.team]||0)+num(pl.expected_goals)+0.02;
    totXa[pl.team]=(totXa[pl.team]||0)+num(pl.expected_assists)+0.02;});
  const out={};
  Object.values(core.players).forEach(pl=>{out[pl.id]={
    xg:clamp((num(pl.expected_goals)+0.02)/(totXg[pl.team]||1),0,0.65),
    xa:clamp((num(pl.expected_assists)+0.02)/(totXa[pl.team]||1),0,0.65)};});
  core._shares=out;return out;
}
function dcModel(core){if(core._dcModel)return core._dcModel;
  const cal=calibration(core);
  return core._dcModel={strengths:teamStrengths(core),shares:playerShares(core),homeAdv:cal.homeAdv||1.12,rho:cal.rho||0};}

/* ---- Experimental-site extensions (same rates as scorerProbs, all players) ---- */
function teamLambdas(core){
  const st=teamStrengths(core),cal=calibration(core),homeAdv=cal.homeAdv||1.12,out={};
  allFixtures(core).filter(f=>f.event===core.next.id).forEach(f=>{
    out[f.id]={
      lh:clamp(LEAGUE_XG*st[f.team_h].att*st[f.team_a].weak*homeAdv,0.15,4.5),
      la:clamp(LEAGUE_XG*st[f.team_a].att*st[f.team_h].weak/homeAdv,0.15,4.5)};
  });
  return out;
}
function goalAssistRates(core){
  /* Per-player expected goals/assists this GW: identical shrunk per-90 rates,
     minutes factor and team factor as scorerProbs; summed over fixtures so a
     double gameweek combines as 1-exp(-total rate). */
  const lambdas=teamLambdas(core),gwPlayed=core.gwPlayed||16,out={};
  Object.values(core.players).forEach(pl=>{
    if(pl.status==="u"){out[pl.id]={goal:0,assist:0};return;}
    const mp=minutesProbs(pl,null,gwPlayed,0);
    const nineties=Math.max(num(pl.minutes)/90,0.1);
    const prior={1:2,2:6,3:3,4:3}[pl.element_type];
    const priorXg={1:0.01,2:0.08,3:0.22,4:0.42}[pl.element_type];
    const priorXa={1:0.01,2:0.08,3:0.20,4:0.16}[pl.element_type];
    const xg90=(num(pl.expected_goals)+priorXg*prior)/(nineties+prior);
    const xa90=(num(pl.expected_assists)+priorXa*prior)/(nineties+prior);
    const mf=clamp(expectedMinutes(pl,mp)/90,0,1);
    let gRate=0,aRate=0;
    (core.fixturesByTeam[pl.team]||[]).filter(f=>f.event===core.next.id).forEach(f=>{
      const lam=f.team_h===pl.team?lambdas[f.id].lh:lambdas[f.id].la;
      const teamF=clamp(lam/LEAGUE_XG,0.5,1.8);
      gRate+=xg90*mf*teamF; aRate+=xa90*mf*teamF;
    });
    out[pl.id]={goal:r2(1-Math.exp(-gRate)),assist:r2(1-Math.exp(-aRate))};
  });
  return out;
}
function differentialScore(xp,ownership,start,risk){
  const reliability=clamp(0.5*clamp(start,0,1)+0.5*(1-clamp(risk,0,100)/100),0,1);
  return {score:r2(xp*(1-Math.sqrt(clamp(ownership,0,100)/100))*reliability),
          reliability:r2(reliability)};
}
function isDifferential(p){
  /* Ownership <10% AND a real start chance, so bench players with low
     ownership are never promoted on ownership alone. */
  return p.ownership<10 && p.start>=0.55 && p.mins>=40 && p.xp>0;
}
function buildPredictions(core){
  const cal=calibration(core);
  const xp={};
  Object.values(core.players).forEach(p=>{
    xp[p.id]=xpFor(p,core.fixturesByTeam,core.teams,core.next.id,null,core.gwPlayed,"en",0,dcModel(core));
  });
  const ga=goalAssistRates(core);
  const players=Object.values(core.players).filter(p=>p.status!=="u").map(p=>{
    const x=xp[p.id],fx=(core.fixturesByTeam[p.team]||[]).filter(f=>f.event===core.next.id);
    const ownership=num(p.selected_by_percent);
    const ds=differentialScore(x.xp,ownership,x.start,x.risk);
    return {id:p.id,name:p.web_name,team:(core.teams[p.team]||{}).short_name||"",
      teamName:(core.teams[p.team]||{}).name||"",element_type:p.element_type,
      price:money(p.now_cost),ownership,photo:p.photo||"",
      xp:x.xp,ceiling:x.ceiling,floor:x.floor,risk:x.risk,start:x.start,mins:x.mins,
      pPlay:x.pPlay??null,p60:x.p60??null,pSub:x.pSub??null,breakdown:x.breakdown||null,
      goal:ga[p.id].goal,assist:ga[p.id].assist,
      diffScore:ds.score,reliability:ds.reliability,
      fxAr:fx.length?fx.map(f=>fxLabel(f,p,core.teams,"ar")).join(" + "):"—",
      fxEn:fx.length?fx.map(f=>fxLabel(f,p,core.teams,"en")).join(" + "):"—"};
  });
  const by=(key,n)=>players.slice().sort((a,b)=>b[key]-a[key]||b.xp-a.xp).slice(0,n);
  const fixtures=allFixtures(core).filter(f=>f.event===core.next.id)
    .sort((a,b)=>String(a.kickoff_time||"").localeCompare(String(b.kickoff_time||""))||a.id-b.id)
    .map(f=>{
      const pr=matchPrediction(core,f);
      const addPhoto=s=>({...s,photo:(core.players[s.id]||{}).photo||""});
      const {home:homeProb,away:awayProb,...rest}=pr;
      return {id:f.id,kickoff:f.kickoff_time||null,
        home:core.teams[f.team_h].name,homeShort:core.teams[f.team_h].short_name,
        away:core.teams[f.team_a].name,awayShort:core.teams[f.team_a].short_name,
        homeProb,awayProb,...rest,
        scorersH:pr.scorersH.map(addPhoto),scorersA:pr.scorersA.map(addPhoto)};
    });
  const cleanSheets=[];
  fixtures.forEach(f=>{
    cleanSheets.push({team:f.home,short:f.homeShort,cs:f.csH,opp:f.awayShort,home:true});
    cleanSheets.push({team:f.away,short:f.awayShort,cs:f.csA,opp:f.homeShort,home:false});
  });
  cleanSheets.sort((a,b)=>b.cs-a.cs);
  return {
    gw:core.next.id,deadline:core.next.deadline_time,at:core.at,stale:!!core.stale,
    modelVersion:MODEL_VERSION,
    model:cal.model||"poisson",rho:cal.rho||0,
    backtest:{matches:cal.matches,outcomeAcc:cal.outcomeAcc,goalMae:cal.goalMae,
      logLoss:cal.logLoss,oldLogLoss:cal.oldLogLoss,rps:cal.rps,oldRps:cal.oldRps,
      csBrier:cal.csBrier,adopted:!!cal.adopted,model:cal.model||"poisson"},
    fixtures,
    topGoal:by("goal",15),topAssist:by("assist",15),topXp:by("xp",15),
    captains:by("xp",10),
    differentials:players.filter(isDifferential)
      .sort((a,b)=>b.diffScore-a.diffScore).slice(0,15),
    cleanSheets,
    players:by("xp",60),
    allPlayers:by("xp",players.length)
  };
}
/* ---- Head-to-head history (Premier League data, DISPLAY ONLY) ----
   Pure helpers so tests can cover filtering/summary/reliability without
   network. Nothing here feeds matchPrediction/xpFor: H2H is context for
   the reader until a backtest proves weighting it helps. */
const PL_ALIASES={
  "brighton":"brighton hove albion","spurs":"tottenham hotspur",
  "tottenham":"tottenham hotspur","wolves":"wolverhampton wanderers",
  "nott m forest":"nottingham forest","nottm forest":"nottingham forest",
  "man city":"manchester city","man utd":"manchester united",
  "leeds":"leeds united","west ham":"west ham united",
  "newcastle":"newcastle united","coventry":"coventry city",
  "hull":"hull city","ipswich":"ipswich town"};
function normalizeTeamName(name){
  let s=String(name||"").toLowerCase().replace(/&/g," ").replace(/[^a-z0-9]+/g," ").trim();
  s=s.replace(/\b(fc|afc)\b/g,"").replace(/\s+/g," ").trim();
  return PL_ALIASES[s]||s;
}
function mapPlTeamId(fplName,plTeams){
  const want=normalizeTeamName(fplName);
  const hit=(plTeams||[]).find(t=>normalizeTeamName(t.name)===want);
  return hit?hit.id:null;
}
function seasonShort(label){
  const m=String(label||"").match(/(\d{4})\D+(\d{2,4})/);
  if(!m)return String(label||"");
  return m[1]+"/"+(m[2].length===4?m[2].slice(2):m[2]);
}
function h2hReliability(meetings){
  /* 5 meetings is a small historical sample, never a future probability:
     reliability is capped at "medium", and drops to "low" when fewer
     than 5 meetings were found or they span more than 3 seasons. */
  const n=(meetings||[]).length;
  if(!n)return{level:"none",meetings:0,seasonsSpanned:0,oldestSeason:null,newestSeason:null};
  const seasons=[...new Set(meetings.map(m=>m.season).filter(Boolean))];
  const years=seasons.map(s=>parseInt(s,10)).filter(isFinite);
  const span=years.length?Math.max(...years)-Math.min(...years)+1:seasons.length;
  /* An ancient sample (e.g. a club back after decades away) is low
     reliability however many meetings it has. */
  const newestYear=years.length?Math.max(...years):null;
  const stale=newestYear!=null&&newestYear<new Date().getUTCFullYear()-2;
  const level=(n<5||span>3||stale)?"low":"medium";
  return{level,meetings:n,seasonsSpanned:span,
    oldestSeason:meetings[n-1].season||null,newestSeason:meetings[0].season||null};
}
function h2hFromFixtures(content,homeId,awayId){
  /* content: PL fixtures for ONE team (the teams param is OR, not AND),
     newest first. Keep only meetings with the opponent, last 5.
     Summary wins/goals are from the upcoming fixture's home/away view. */
  const meetings=(content||[])
    .filter(m=>Array.isArray(m.teams)&&m.teams.length===2&&
      m.teams.some(t=>t.team&&t.team.id===homeId)&&
      m.teams.some(t=>t.team&&t.team.id===awayId)&&
      m.teams.every(t=>t.score!=null))
    .slice(0,5)
    .map(m=>{
      const millis=m.kickoff&&m.kickoff.millis;
      return{date:millis?new Date(millis).toISOString().slice(0,10):null,
        kickoffLabel:(m.kickoff&&m.kickoff.label)||null,
        season:seasonShort(m.gameweek&&m.gameweek.compSeason&&m.gameweek.compSeason.label),
        home:m.teams[0].team.name,away:m.teams[1].team.name,
        homeScore:m.teams[0].score,awayScore:m.teams[1].score,
        homeId:m.teams[0].team.id,awayId:m.teams[1].team.id};
    });
  const summary={played:meetings.length,homeWins:0,awayWins:0,draws:0,
    homeGoals:0,awayGoals:0,btts:0,over25:0};
  meetings.forEach(m=>{
    const hg=m.homeId===homeId?m.homeScore:m.awayScore;
    const ag=m.homeId===homeId?m.awayScore:m.homeScore;
    summary.homeGoals+=hg;summary.awayGoals+=ag;
    if(hg>ag)summary.homeWins++;else if(ag>hg)summary.awayWins++;else summary.draws++;
    if(m.homeScore>0&&m.awayScore>0)summary.btts++;
    if(m.homeScore+m.awayScore>=3)summary.over25++;
  });
  return{source:"Premier League",meetings,summary,reliability:h2hReliability(meetings)};
}
/*MODEL-END*/

/* ---- Official FPL fetch with ~5 min cache + stale fallback ---- */
let lastGood=new Map();
async function fetchJson(url,ctx,opts={}){
  const ttl=opts.ttl||300,attempts=opts.attempts||2;
  const mem=lastGood.get(url);
  if(mem&&Date.now()-Date.parse(mem.at)<ttl*1000)return{data:mem.data,stale:false,at:mem.at};
  const cache=typeof caches!=="undefined"?caches.default:null;
  const key=new Request(url);
  if(cache){try{const hit=await cache.match(key);
    if(hit){const at=hit.headers.get("x-at")||new Date().toISOString();
      if(Date.now()-Date.parse(at)<ttl*1000){
        const data=await hit.json();
        lastGood.set(url,{data,at});return{data,stale:false,at};}}}catch(e){}}
  let lastErr=null;
  for(let attempt=0;attempt<attempts;attempt++){
    try{
      const ctl=new AbortController();const to=setTimeout(()=>ctl.abort(),opts.timeout||8000);
      let r;
      try{r=await fetch(url,{headers:opts.headers||
        {"User-Agent":"Mozilla/5.0 FPL Differential Predictions","Accept":"application/json"},
        signal:ctl.signal});}
      finally{clearTimeout(to);}
      if(!r.ok)throw new Error("HTTP "+r.status);
      const data=await r.json();const at=new Date().toISOString();
      lastGood.set(url,{data,at});
      if(cache&&ctx&&ctx.waitUntil){
        const resp=new Response(JSON.stringify(data),{headers:{"Content-Type":"application/json","Cache-Control":"public, max-age="+ttl,"x-at":at}});
        ctx.waitUntil(cache.put(key,resp).catch(()=>{}));
      }
      return{data,stale:false,at};
    }catch(e){lastErr=e;if(attempt+1<attempts)await new Promise(res=>setTimeout(res,400));}
  }
  const lg=lastGood.get(url);
  if(lg)return{data:lg.data,stale:true,at:lg.at};
  throw lastErr;
}

/* ---- Head-to-head fetch (Premier League public data, display only) ----
   One fixtures fetch per distinct home team per cache window (1h; history
   changes rarely). Any failure leaves h2h null and the page/API still work. */
/*H2H-START*/
const PL_API="https://footballapi.pulselive.com/football";
const PL_HEADERS={"User-Agent":"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
  "Origin":"https://www.premierleague.com","Accept":"application/json"};
async function plTeams(ctx){
  /* Current-season team list, season id discovered (not hardcoded).
     Fall back to the all-clubs list if discovery fails. Cached 24h. */
  try{
    const cs=await fetchJson(PL_API+"/competitions/1/compseasons?pageSize=1",ctx,
      {ttl:86400,attempts:1,headers:PL_HEADERS});
    const id=cs.data&&cs.data.content&&cs.data.content[0]&&cs.data.content[0].id;
    if(id){
      const t=await fetchJson(PL_API+"/teams?pageSize=100&compSeasons="+id,ctx,
        {ttl:86400,attempts:1,headers:PL_HEADERS});
      if(t.data&&Array.isArray(t.data.content)&&t.data.content.length)return t.data.content;
    }
  }catch(e){}
  const t=await fetchJson(PL_API+"/teams?pageSize=100",ctx,
    {ttl:86400,attempts:1,headers:PL_HEADERS});
  return(t.data&&t.data.content)||[];
}
async function attachH2h(pred,ctx){
  try{
    const teams=await plTeams(ctx);
    await Promise.all(pred.fixtures.map(async f=>{
      try{
        const homeId=mapPlTeamId(f.home,teams),awayId=mapPlTeamId(f.away,teams);
        if(homeId==null||awayId==null){f.h2h=null;return;}
        /* pageSize 150 (~4 seasons): 100 only reaches 4 meetings for
           ever-present pairs who have not met yet this season. */
        const url=PL_API+"/fixtures?comps=1&teams="+homeId+
          "&pageSize=150&sort=desc&statuses=C";
        const r=await fetchJson(url,ctx,{ttl:3600,attempts:1,timeout:15000,headers:PL_HEADERS});
        f.h2h=h2hFromFixtures(r.data&&r.data.content,homeId,awayId);
      }catch(e){f.h2h=null;}
    }));
  }catch(e){pred.fixtures.forEach(f=>{if(!("h2h" in f))f.h2h=null;});}
  return pred;
}
/*H2H-END*/
let _coreValue=null,_coreAt=0,_predValue=null;
async function loadPredictions(ctx){
  if(_coreValue&&_predValue&&Date.now()-_coreAt<=300000)return _predValue;
  const[boot,fixtures]=await Promise.all([
    fetchJson(FPL+"/bootstrap-static/",ctx),
    fetchJson(FPL+"/fixtures/",ctx)]);
  const b=boot.data,teams={},players={},fixturesByTeam={};
  b.teams.forEach(t=>teams[t.id]=t);
  b.elements.forEach(p=>players[p.id]=p);
  fixtures.data.forEach(f=>{
    (fixturesByTeam[f.team_h]=fixturesByTeam[f.team_h]||[]).push(f);
    (fixturesByTeam[f.team_a]=fixturesByTeam[f.team_a]||[]).push(f);});
  const gf={},ga={},played={};
  fixtures.data.forEach(f=>{if(!isFinishedFixture(f))return;
    gf[f.team_h]=(gf[f.team_h]||0)+f.team_h_score;ga[f.team_h]=(ga[f.team_h]||0)+f.team_a_score;played[f.team_h]=(played[f.team_h]||0)+1;
    gf[f.team_a]=(gf[f.team_a]||0)+f.team_a_score;ga[f.team_a]=(ga[f.team_a]||0)+f.team_h_score;played[f.team_a]=(played[f.team_a]||0)+1;});
  Object.values(teams).forEach(t=>{const n=played[t.id]||1;t.gf90=(gf[t.id]||0)/n;t.ga90=(ga[t.id]||0)/n;});
  const current=b.events.find(e=>e.is_current)||b.events.filter(e=>e.finished).pop();
  const next=b.events.find(e=>e.is_next)||b.events.find(e=>!e.finished);
  if(!next)throw new Error("no next gameweek");
  const core={b,teams,players,fixturesByTeam,current,next,
    stale:boot.stale||fixtures.stale,at:boot.at,gwPlayed:current?current.id:0};
  /* Stale fallback must retry in ~45s, not lock in for the full 5 min. */
  _coreValue=core;_coreAt=Date.now()-(core.stale?255000:0);
  /* H2H attached after the model is built: display only, numbers unchanged. */
  _predValue=await attachH2h(buildPredictions(core),ctx);
  return _predValue;
}

/* ---- Page ---- */
function pageHtml(data){
  const json=JSON.stringify(data).replace(/</g,"\\u003c");
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>FPL Differential — التوقعات (تجريبي)</title>
<style>
:root{--bg:#04170c;--card:#0a2a18;--card2:#0d3520;--line:rgba(163,230,53,.25);--lime:#a3e635;--gold:#facc15;--txt:#f0fdf4;--mut:#a7c4b0}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;line-height:1.55}
.wrap{max-width:880px;margin:0 auto;padding:14px 12px 48px}
header{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 2px 4px}
h1{font-size:24px;margin:0}.badge{background:var(--gold);color:#1a1200;font-weight:800;border-radius:999px;padding:2px 12px;font-size:13px}
.lang{margin-inline-start:auto;display:flex;gap:6px}
.lang button{background:var(--card);color:var(--txt);border:1px solid var(--line);border-radius:999px;padding:6px 14px;font-size:14px;cursor:pointer}
.lang button.on{background:var(--lime);color:#0a1f05;font-weight:800}
.sub{color:var(--mut);font-size:14.5px;margin:4px 2px 10px}
.meta{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}
.chip{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:8px 12px;font-size:14px}
.chip b{color:var(--lime)}
nav{display:flex;gap:6px;overflow-x:auto;padding:6px 0 12px;scrollbar-width:none}
nav a{white-space:nowrap;color:var(--txt);text-decoration:none;background:var(--card);border:1px solid var(--line);border-radius:999px;padding:7px 14px;font-size:14px}
section{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:16px 14px;margin:0 0 16px}
h2{font-size:20px;margin:0 0 4px}h3{font-size:16px;margin:16px 0 8px;color:var(--lime)}
.note{color:var(--mut);font-size:13.5px;margin:0 0 12px}
.match{background:var(--card2);border:1px solid var(--line);border-radius:16px;padding:12px;margin:0 0 12px}
.teams{display:flex;justify-content:space-between;align-items:center;gap:8px;font-weight:800;font-size:17px}
.xg{color:var(--lime);font-size:15px;white-space:nowrap}
.bar{display:flex;height:26px;border-radius:9px;overflow:hidden;margin:10px 0 6px;font-size:12.5px;font-weight:700}
.bar div{display:flex;align-items:center;justify-content:center;min-width:0;overflow:hidden;white-space:nowrap}
.bh{background:var(--lime);color:#0a1f05}.bd{background:#3f6212;color:#ecfccb}.ba{background:#14532d;color:#dcfce7}
.grid{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:13.5px;color:var(--mut)}
.grid b{color:var(--txt)}
.scorers{font-size:13.5px;color:var(--mut);margin-top:8px}
.h2h{margin-top:10px;border-top:1px dashed var(--line);padding-top:8px;font-size:13.5px}
.h2h .ht{font-weight:800;color:var(--lime)}
.h2h .src{color:var(--mut);font-weight:600;font-size:12px}
.h2h .mrow{display:flex;justify-content:space-between;gap:8px;padding:3px 0;color:var(--mut)}
.h2h .mrow b{color:var(--txt);white-space:nowrap}
.h2h .sum{margin-top:6px;color:var(--mut)}
.h2h .rel{margin-top:4px;color:var(--gold);font-size:12.5px}
.row{display:flex;align-items:center;gap:10px;padding:8px 4px;border-bottom:1px solid rgba(163,230,53,.12)}
.row:last-child{border-bottom:none}
.rank{width:26px;text-align:center;font-weight:800;color:var(--lime);flex:0 0 auto}
.ph{width:42px;height:52px;border-radius:10px;object-fit:cover;object-position:top;background:rgba(0,0,0,.35);flex:0 0 auto}
.phf{width:42px;height:52px;border-radius:10px;background:rgba(0,0,0,.35);color:var(--lime);display:flex;align-items:center;justify-content:center;font-weight:800;flex:0 0 auto}
.who{flex:1;min-width:0}.who .nm{font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.who .dt{color:var(--mut);font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.big{font-size:19px;font-weight:900;color:var(--lime);text-align:end;flex:0 0 auto}
.big small{display:block;font-size:11px;color:var(--mut);font-weight:600}
.num{direction:ltr;unicode-bidi:isolate}
footer{color:var(--mut);font-size:13.5px;text-align:center;padding:8px}
footer a{color:var(--lime)}
.err{background:#3a0d0d;border:1px solid #b91c1c;border-radius:16px;padding:18px;text-align:center}
</style>
</head>
<body>
<div class="wrap">
<header>
  <h1 id="title"></h1><span class="badge" id="expBadge"></span>
  <div class="lang"><button id="btnAr" type="button">عربي</button><button id="btnEn" type="button">English</button></div>
</header>
<p class="sub" id="subtitle"></p>
<div class="meta" id="meta"></div>
<nav id="nav"></nav>
<main id="main"></main>
<footer id="foot"></footer>
</div>
<script>
const D=${json};
const T={
 ar:{title:"توقعات FPL Differential",exp:"تجريبي",
  subtitle:"موقع تجريبي منفصل لاختبار محرك التوقعات. الأرقام تقديرات من نموذج رياضي وبيانات FPL الرسمية، مش ضمان.",
  gw:"الجولة",deadline:"الديدلاين",gmt:"بتوقيت GMT",left:"المتبقي",model:"النموذج",updated:"آخر تحديث",
  navMatches:"المباريات",navPlayers:"اللاعبون",navCaptain:"الكابتن",navDiff:"الديفيرينشال",navCs:"الشباك النظيفة",navAcc:"الدقة",
  matches:"من يفوز بالمباراة؟",matchesNote:"احتمالات الفوز والتعادل والخسارة، الأهداف المتوقعة لكل فريق، والنتيجة الأكثر احتمالاً.",
  draw:"تعادل",expGoals:"أهداف متوقعة",likelyScore:"النتيجة الأقرب",cs:"شباك نظيفة",btts:"الفريقان يسجلان",over:"أكثر من",
  scorers:"أقرب المسجلين",goalWord:"هدف",assistWord:"صناعة",
  h2hTitle:"الهستوري بين الفريقين",h2hSource:"بيانات Premier League",
  h2hNote:"الهستوري معروض للسياق بس، ومش محسوب في النموذج لعند ما يثبت اختبار تاريخي إنه يساعد.",
  h2hNone:"لا توجد مواجهات سابقة في الدوري الممتاز في البيانات المتاحة",
  h2hFewer:"هذوما كل المواجهات اللي لقيناها في البيانات المتاحة",
  lastMeetings:"آخر المواجهات",winsWord:"فوز",drawsWord:"تعادل",goalsWord:"الأهداف",
  relTitle:"موثوقية العينة التاريخية",relLow:"منخفضة",relMedium:"متوسطة",
  meetingsWord:"مواجهات",seasonsWord:"مواسم",
  relNote:"عينة تاريخية صغيرة، ليست احتمالًا مستقبليًا",
  players:"من يسجل أو يصنع؟",playersNote:"احتمال تسجيل هدف واحد على الأقل، واحتمال صناعة هدف واحد على الأقل، في الجولة الجاية.",
  topGoal:"أعلى احتمال تسجيل",topAssist:"أعلى احتمال صناعة",topXp:"أعلى نقاط متوقعة xP",
  captain:"من الكابتن؟",captainNote:"مرتبين بالنقاط المتوقعة xP، مع السقف والمخاطرة والملكية والمباراة.",
  ceiling:"السقف",risk:"المخاطرة",ownership:"الملكية",start:"احتمال البدء",mins:"دقائق متوقعة",price:"السعر",
  diff:"الديفيرينشال",diffNote:"ملكية أقل من 10% مع احتمال بدء حقيقي، باش الاحتياطي ما يطلعش غير على خاطر ملكيته منخفضة.",
  diffFormula:"درجة الديفيرينشال = xP × (1 − جذر الملكية) × الموثوقية. الموثوقية من احتمال البدء والمخاطرة، والمخاطرة معروضة بروحها.",
  diffScore:"الدرجة",reliability:"الموثوقية",
  csTitle:"الشباك النظيفة",csNote:"احتمال كل فريق يطلع بشباك نظيفة في الجولة الجاية.",vs:"ضد",home:"في ملعبه",away:"خارج ملعبه",
  acc:"دقة النموذج",accNote:"اختبار تاريخي جولة بجولة على مباريات فاتت، كل جولة تنحسب من اللي قبلها بس. هذا اختبار للماضي، مش ضمان للمستقبل.",
  accMatches:"مباراة مختبرة",accOutcome:"دقة النتيجة",accMae:"متوسط خطأ الأهداف",accLog:"Log Loss",accPoisson:"بواسون",accRps:"RPS",
  pos:{1:"حارس",2:"مدافع",3:"وسط",4:"مهاجم"},
  foot:"موقع تجريبي. الموقع الرئيسي:",stale:"البيانات من آخر نسخة محفوظة",
  days:"يوم",hours:"ساعة",minutes:"دقيقة",seconds:"ثانية",done:"الديدلاين فات"},
 en:{title:"FPL Differential Predictions",exp:"Experimental",
  subtitle:"A separate experimental site for testing the prediction engine. Figures are estimates from a mathematical model and official FPL data, not a guarantee.",
  gw:"Gameweek",deadline:"Deadline",gmt:"GMT",left:"Time left",model:"Model",updated:"Updated",
  navMatches:"Matches",navPlayers:"Players",navCaptain:"Captain",navDiff:"Differentials",navCs:"Clean sheets",navAcc:"Accuracy",
  matches:"Who wins each match?",matchesNote:"Win, draw and loss probabilities, expected goals per team, and the most likely score.",
  draw:"Draw",expGoals:"expected goals",likelyScore:"Most likely score",cs:"Clean sheet",btts:"Both teams score",over:"Over",
  scorers:"Likely scorers",goalWord:"goal",assistWord:"assist",
  h2hTitle:"Head-to-head history",h2hSource:"Premier League data",
  h2hNote:"Head-to-head is shown for context only and is not weighted in the model until a backtest proves it helps.",
  h2hNone:"No previous Premier League meetings in the available data",
  h2hFewer:"These are all the meetings found in the available data",
  lastMeetings:"Last meetings",winsWord:"wins",drawsWord:"draws",goalsWord:"Goals",
  relTitle:"Historical Sample Reliability",relLow:"Low",relMedium:"Medium",
  meetingsWord:"meetings",seasonsWord:"seasons",
  relNote:"Small historical sample, not a future probability",
  players:"Who scores or assists?",playersNote:"Probability of at least one goal, and at least one assist, in the next gameweek.",
  topGoal:"Highest goal probability",topAssist:"Highest assist probability",topXp:"Highest expected points (xP)",
  captain:"Who should be captain?",captainNote:"Ranked by expected points (xP), with ceiling, risk, ownership and fixture.",
  ceiling:"Ceiling",risk:"Risk",ownership:"Ownership",start:"Start chance",mins:"Expected minutes",price:"Price",
  diff:"Differential Finder",diffNote:"Ownership under 10% with a real start chance, so bench players are not promoted on low ownership alone.",
  diffFormula:"Differential Score = xP × (1 − sqrt(ownership)) × reliability. Reliability comes from start chance and risk; risk is shown separately.",
  diffScore:"Score",reliability:"Reliability",
  csTitle:"Clean sheets",csNote:"Each team's clean-sheet probability in the next gameweek.",vs:"vs",home:"at home",away:"away",
  acc:"Model accuracy",accNote:"Walk-forward backtest on past matches: each gameweek is predicted from earlier ones only. A test of the past, not a guarantee.",
  accMatches:"matches tested",accOutcome:"Outcome accuracy",accMae:"Goal MAE",accLog:"Log loss",accPoisson:"Poisson",accRps:"RPS",
  pos:{1:"GK",2:"DEF",3:"MID",4:"FWD"},
  foot:"Experimental site. Main site:",stale:"Showing last saved data",
  days:"d",hours:"h",minutes:"m",seconds:"s",done:"Deadline passed"}
};
let lang=localStorage.getItem("fplpred-lang")||"ar";
const esc=s=>String(s==null?"":s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const pct=v=>Math.round(v*100)+"%";
const num=v=>'<span class="num">'+esc(v)+"</span>";
function photo(p){
  if(!p.photo)return '<div class="phf">'+esc((p.name||"?").slice(0,1))+"</div>";
  const url="https://resources.premierleague.com/premierleague25/photos/players/110x140/"+String(p.photo).replace(".jpg",".png");
  return '<img class="ph" loading="lazy" alt="" src="'+url+'" onerror="this.outerHTML=\\'<div class=&quot;phf&quot;>'+esc((p.name||"?").slice(0,1))+'</div>\\'">';
}
function playerRow(p,i,t,bigVal,bigLabel,detail){
  return '<div class="row"><div class="rank num">'+(i+1)+"</div>"+photo(p)+
   '<div class="who"><div class="nm">'+esc(p.name)+'</div><div class="dt">'+
   esc(p.team)+" · "+esc(t.pos[p.element_type]||"")+" · "+esc(lang==="ar"?p.fxAr:p.fxEn)+
   (detail?" · "+detail:"")+"</div></div>"+
   '<div class="big num">'+esc(bigVal)+"<small>"+esc(bigLabel)+"</small></div></div>";
}
function countdown(t){
  const ms=new Date(D.deadline).getTime()-Date.now();
  if(ms<=0)return t.done;
  const d=Math.floor(ms/86400000),h=Math.floor(ms%86400000/3600000),
        m=Math.floor(ms%3600000/60000),s=Math.floor(ms%60000/1000);
  return d+" "+t.days+" "+h+" "+t.hours+" "+m+" "+t.minutes+" "+s+" "+t.seconds;
}
function h2hHtml(f,t){
  let h='<div class="h2h"><span class="ht">'+esc(t.h2hTitle)+'</span> <span class="src">('+
    esc(t.h2hSource)+")</span>";
  const hh=f.h2h;
  if(!hh||!hh.meetings||!hh.meetings.length)
    return h+'<div class="sum">'+esc(t.h2hNone)+"</div></div>";
  h+=hh.meetings.map(m=>'<div class="mrow"><span>'+esc(m.home)+' <b class="num">'+
    m.homeScore+"-"+m.awayScore+"</b> "+esc(m.away)+'</span><span class="num">'+
    esc(m.date||"")+" · "+esc(m.season||"")+"</span></div>").join("");
  const s=hh.summary;
  h+='<div class="sum">'+esc(t.lastMeetings)+" "+num(s.played)+": "+
    esc(t.winsWord)+" "+esc(f.homeShort)+" "+num(s.homeWins)+" · "+esc(t.drawsWord)+" "+num(s.draws)+
    " · "+esc(t.winsWord)+" "+esc(f.awayShort)+" "+num(s.awayWins)+" · "+esc(t.goalsWord)+
    ' <span class="num">'+s.homeGoals+"-"+s.awayGoals+"</span> · BTTS "+
    '<span class="num">'+s.btts+"/"+s.played+'</span> · Over 2.5 <span class="num">'+
    s.over25+"/"+s.played+"</span>"+
    (s.played<5?"<br>"+esc(t.h2hFewer):"")+"</div>";
  const r=hh.reliability||{};
  const lvl=r.level==="medium"?t.relMedium:t.relLow;
  h+='<div class="rel">'+esc(t.relTitle)+": "+esc(lvl)+" — "+num(r.meetings||s.played)+" "+
    esc(t.meetingsWord)+" · "+num(r.seasonsSpanned||0)+" "+esc(t.seasonsWord)+
    (r.oldestSeason&&r.newestSeason?' (<span class="num">'+esc(r.oldestSeason)+"–"+
      esc(r.newestSeason)+"</span>)":"")+". "+esc(t.relNote)+".</div>";
  return h+"</div>";
}
function render(){
  const t=T[lang];
  document.documentElement.lang=lang;
  document.documentElement.dir=lang==="ar"?"rtl":"ltr";
  document.title="FPL Differential — "+(lang==="ar"?"التوقعات (تجريبي)":"Predictions (Experimental)");
  document.getElementById("title").textContent=t.title;
  document.getElementById("expBadge").textContent=t.exp;
  document.getElementById("subtitle").textContent=t.subtitle;
  document.getElementById("btnAr").className=lang==="ar"?"on":"";
  document.getElementById("btnEn").className=lang==="en"?"on":"";
  const dl=new Date(D.deadline);
  const dlTxt=dl.toISOString().slice(0,10)+" "+dl.toISOString().slice(11,16);
  document.getElementById("meta").innerHTML=
    '<span class="chip">'+t.gw+" "+num(D.gw)+"</span>"+
    '<span class="chip">'+t.deadline+" "+num(dlTxt)+" "+t.gmt+"</span>"+
    '<span class="chip">'+t.left+': <b class="num" id="cd">'+esc(countdown(t))+"</b></span>"+
    '<span class="chip">'+t.model+": <b>"+esc(D.model==="dixon-coles"?"Dixon-Coles":"Poisson")+"</b></span>"+
    (D.stale?'<span class="chip">'+esc(t.stale)+"</span>":"");
  const nav=[["matches",t.navMatches],["players",t.navPlayers],["captain",t.navCaptain],
             ["diff",t.navDiff],["cs",t.navCs],["acc",t.navAcc]];
  document.getElementById("nav").innerHTML=nav.map(n=>'<a href="#'+n[0]+'">'+esc(n[1])+"</a>").join("");
  let h="";
  h+='<section id="matches"><h2>'+esc(t.matches)+'</h2><p class="note">'+esc(t.matchesNote)+
    "<br>"+esc(t.h2hNote)+"</p>";
  D.fixtures.forEach(f=>{
    const sc=s=>esc(s.name)+" "+num(pct(s.goal))+" "+t.goalWord+" · "+num(pct(s.assist))+" "+t.assistWord;
    h+='<div class="match"><div class="teams"><span>'+esc(f.home)+'</span><span class="xg num">'+
      f.xgH.toFixed(2)+" — "+f.xgA.toFixed(2)+'</span><span>'+esc(f.away)+"</span></div>"+
      '<div class="grid"><span>'+esc(t.expGoals)+"</span></div>"+
      '<div class="bar"><div class="bh" style="width:'+(f.homeProb*100)+'%">'+esc(f.homeShort)+" "+pct(f.homeProb)+"</div>"+
      '<div class="bd" style="width:'+(f.draw*100)+'%">'+esc(t.draw)+" "+pct(f.draw)+"</div>"+
      '<div class="ba" style="width:'+(f.awayProb*100)+'%">'+esc(f.awayShort)+" "+pct(f.awayProb)+"</div></div>"+
      '<div class="grid"><span>'+esc(t.likelyScore)+" <b class=\\"num\\">"+esc(f.score)+"</b> ("+num(pct(f.scoreProb))+")</span>"+
      "<span>"+esc(t.cs)+" "+esc(f.homeShort)+" <b>"+num(pct(f.csH))+"</b> · "+esc(f.awayShort)+" <b>"+num(pct(f.csA))+"</b></span>"+
      "<span>"+esc(t.btts)+" <b>"+num(pct(f.btts))+"</b></span>"+
      "<span>"+esc(t.over)+' 1.5 <b>'+num(pct(f.over15))+"</b></span>"+
      "<span>"+esc(t.over)+' 2.5 <b>'+num(pct(f.over25))+"</b></span>"+
      "<span>"+esc(t.over)+' 3.5 <b>'+num(pct(f.over35))+"</b></span></div>"+
      '<div class="scorers">'+esc(t.scorers)+" — "+esc(f.homeShort)+": "+f.scorersH.map(sc).join(" · ")+
      "<br>"+esc(t.scorers)+" — "+esc(f.awayShort)+": "+f.scorersA.map(sc).join(" · ")+"</div>"+
      h2hHtml(f,t)+"</div>";
  });
  h+="</section>";
  h+='<section id="players"><h2>'+esc(t.players)+'</h2><p class="note">'+esc(t.playersNote)+"</p>";
  h+="<h3>"+esc(t.topGoal)+"</h3>"+D.topGoal.map((p,i)=>playerRow(p,i,t,pct(p.goal),t.goalWord,
      t.assistWord+" "+pct(p.assist)+" · xP "+p.xp.toFixed(2))).join("");
  h+="<h3>"+esc(t.topAssist)+"</h3>"+D.topAssist.map((p,i)=>playerRow(p,i,t,pct(p.assist),t.assistWord,
      t.goalWord+" "+pct(p.goal)+" · xP "+p.xp.toFixed(2))).join("");
  h+="<h3>"+esc(t.topXp)+"</h3>"+D.topXp.map((p,i)=>playerRow(p,i,t,p.xp.toFixed(2),"xP",
      t.goalWord+" "+pct(p.goal)+" · "+t.assistWord+" "+pct(p.assist))).join("");
  h+="</section>";
  h+='<section id="captain"><h2>'+esc(t.captain)+'</h2><p class="note">'+esc(t.captainNote)+"</p>"+
    D.captains.map((p,i)=>playerRow(p,i,t,p.xp.toFixed(2),"xP",
      t.ceiling+" "+p.ceiling.toFixed(2)+" · "+t.risk+" "+p.risk+" · "+t.ownership+" "+p.ownership+"% · "+
      t.start+" "+pct(p.start))).join("")+"</section>";
  h+='<section id="diff"><h2>'+esc(t.diff)+'</h2><p class="note">'+esc(t.diffNote)+"<br>"+esc(t.diffFormula)+"</p>"+
    D.differentials.map((p,i)=>playerRow(p,i,t,p.diffScore.toFixed(2),t.diffScore,
      "xP "+p.xp.toFixed(2)+" · "+t.ownership+" "+p.ownership+"% · "+t.start+" "+pct(p.start)+" · "+
      t.risk+" "+p.risk+" · "+t.reliability+" "+pct(p.reliability)+" · "+t.price+" £"+p.price.toFixed(1)+"m")).join("")+"</section>";
  h+='<section id="cs"><h2>'+esc(t.csTitle)+'</h2><p class="note">'+esc(t.csNote)+"</p>"+
    D.cleanSheets.map((c,i)=>'<div class="row"><div class="rank num">'+(i+1)+
      '</div><div class="who"><div class="nm">'+esc(c.team)+'</div><div class="dt">'+
      esc(t.vs)+" "+esc(c.opp)+" · "+esc(c.home?t.home:t.away)+'</div></div>'+
      '<div class="big num">'+pct(c.cs)+"<small>"+esc(t.cs)+"</small></div></div>").join("")+"</section>";
  const b=D.backtest;
  h+='<section id="acc"><h2>'+esc(t.acc)+'</h2><p class="note">'+esc(t.accNote)+"</p>"+
    '<div class="grid" style="font-size:15px">'+
    "<span><b>"+num(b.matches)+"</b> "+esc(t.accMatches)+"</span>"+
    "<span>"+esc(t.accOutcome)+" <b>"+num(pct(b.outcomeAcc||0))+"</b></span>"+
    "<span>"+esc(t.accMae)+" <b>"+num(b.goalMae)+"</b></span>"+
    "<span>"+esc(t.accLog)+" <b>"+num(b.logLoss)+"</b> ("+esc(t.accPoisson)+" "+num(b.oldLogLoss)+")</span>"+
    "<span>"+esc(t.accRps)+" <b>"+num(b.rps)+"</b></span></div></section>";
  document.getElementById("main").innerHTML=h;
  document.getElementById("foot").innerHTML=esc(t.foot)+
    ' <a href="https://app.fpldiff.workers.dev">app.fpldiff.workers.dev</a>';
}
document.getElementById("btnAr").onclick=()=>{lang="ar";localStorage.setItem("fplpred-lang",lang);render();};
document.getElementById("btnEn").onclick=()=>{lang="en";localStorage.setItem("fplpred-lang",lang);render();};
render();
setInterval(()=>{const el=document.getElementById("cd");if(el)el.textContent=countdown(T[lang]);},1000);
</script>
</body>
</html>`;
}
function errorHtml(){
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>FPL Differential — التوقعات (تجريبي)</title>
<style>body{margin:0;background:#04170c;color:#f0fdf4;font-family:system-ui,Arial,sans-serif}
.wrap{max-width:640px;margin:0 auto;padding:40px 16px;text-align:center}
.badge{background:#facc15;color:#1a1200;font-weight:800;border-radius:999px;padding:2px 12px;font-size:13px}
a{color:#a3e635}</style></head><body><div class="wrap">
<h1>توقعات FPL Differential <span class="badge">تجريبي</span></h1>
<p>تعذّر تحميل بيانات FPL الرسمية توا. جرّب بعد شوية.</p>
<p dir="ltr">Official FPL data could not be loaded right now. Please try again shortly.</p>
<p><a href="/">إعادة المحاولة / Retry</a> · <a href="https://app.fpldiff.workers.dev">app.fpldiff.workers.dev</a></p>
</div></body></html>`;
}

/* ---- Server ---- */
const HEADERS={"X-Robots-Tag":"noindex, nofollow","X-Content-Type-Options":"nosniff",
  "Referrer-Policy":"no-referrer"};
function jsonResp(obj,status=200){
  return new Response(JSON.stringify(obj),{status,headers:{...HEADERS,
    "Content-Type":"application/json; charset=utf-8","Cache-Control":"public, max-age=120"}});
}
export default{
  async fetch(request,env,ctx){ // env required: ctx is 3rd arg in Workers
    const url=new URL(request.url);
    const path=url.pathname;
    if(path==="/health")return jsonResp({ok:true,experimental:true});
    if(path==="/robots.txt")
      return new Response("User-agent: *\nDisallow: /\n",{headers:{...HEADERS,"Content-Type":"text/plain"}});
    const api={
      "/api/predictions/fixtures":d=>({gw:d.gw,deadline:d.deadline,model:d.model,modelVersion:d.modelVersion,fixtures:d.fixtures}),
      "/api/predictions/players":d=>({gw:d.gw,deadline:d.deadline,model:d.model,modelVersion:d.modelVersion,
        topGoal:d.topGoal,topAssist:d.topAssist,topXp:d.topXp,players:d.players,allPlayers:d.allPlayers}),
      "/api/predictions/differentials":d=>({gw:d.gw,deadline:d.deadline,model:d.model,modelVersion:d.modelVersion,
        formula:"xP * (1 - sqrt(ownership/100)) * reliability; ownership<10%, start>=55%",
        differentials:d.differentials}),
      "/api/predictions/captains":d=>({gw:d.gw,deadline:d.deadline,model:d.model,modelVersion:d.modelVersion,captains:d.captains}),
      "/api/predictions/clean-sheets":d=>({gw:d.gw,deadline:d.deadline,model:d.model,modelVersion:d.modelVersion,cleanSheets:d.cleanSheets}),
      "/api/predictions/accuracy":d=>({gw:d.gw,model:d.model,modelVersion:d.modelVersion,backtest:d.backtest,
        note:"Walk-forward backtest on past matches; not a guarantee."})
    };
    try{
      if(api[path]){
        const d=await loadPredictions(ctx);
        return jsonResp({experimental:true,...api[path](d)});
      }
      if(path==="/"||path==="/index.html"){
        const d=await loadPredictions(ctx);
        return new Response(pageHtml(d),{headers:{...HEADERS,
          "Content-Type":"text/html; charset=utf-8","Cache-Control":"public, max-age=120"}});
      }
      return jsonResp({error:"not found"},404);
    }catch(e){
      if(path.startsWith("/api/"))
        return jsonResp({error:"official FPL data unavailable",experimental:true},503);
      return new Response(errorHtml(),{status:503,headers:{...HEADERS,
        "Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"}});
    }
  }
};
