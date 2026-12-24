// Tests for the experimental predictions worker model section.
import {readFileSync} from "node:fs";
const src=readFileSync(new URL("./worker.js",import.meta.url),"utf8");
const model=src.split("/*MODEL-START*/")[1].split("/*MODEL-END*/")[0];
const M=new Function(model+";return{matchProbs,matchProbsRaw,backtestMatches,isFinishedFixture,poissonFloorExpectation,xpFor,differentialScore,isDifferential,buildPredictions,minutesProbs,expectedMinutes,calibration,MODEL_VERSION,normalizeTeamName,mapPlTeamId,h2hFromFixtures,h2hReliability};")();
let pass=0,fail=0;
const ok=(name,cond)=>{cond?pass++:fail++;console.log((cond?"PASS ":"FAIL ")+name);};
const near=(a,b,tol=0.02)=>Math.abs(a-b)<=tol;

// Match probabilities sum and over/under ordering
for(const[lh,la,rho]of[[1.85,1.1,-0.1],[0.6,2.4,0],[1.35,1.35,-0.05]]){
  const p=M.matchProbs(lh,la,rho);
  ok(`W/D/L sums ~1 (${lh},${la})`,near(p.home+p.draw+p.away,1,0.03));
  ok(`over15>=over25>=over35 (${lh},${la})`,p.over15>=p.over25&&p.over25>=p.over35);
  ok(`overs in [0,1] (${lh},${la})`,[p.over15,p.over25,p.over35,p.btts].every(v=>v>=0&&v<=1));
  ok(`score prob sane (${lh},${la})`,p.scoreProb>0&&p.scoreProb<0.4&&/^\d-\d$/.test(p.score));
}
ok("stronger home team favoured",M.matchProbs(2.2,0.8,-0.1).home>M.matchProbs(2.2,0.8,-0.1).away);
ok("more goals -> higher over25",M.matchProbs(2.5,2.0,0).over25>M.matchProbs(0.7,0.6,0).over25);

// Differential score: formula, ownership effect, reliability effect
const d1=M.differentialScore(6,4,0.9,20),d2=M.differentialScore(6,36,0.9,20),d3=M.differentialScore(6,4,0.4,80);
ok("diff score formula",near(d1.score,6*(1-Math.sqrt(0.04))*d1.reliability,0.02));
ok("lower ownership scores higher",d1.score>d2.score);
ok("lower reliability scores lower",d1.score>d3.score);
ok("reliability in [0,1]",d1.reliability>=0&&d1.reliability<=1);

// Differential gate: bench / high ownership excluded
ok("gate admits low-own starter",M.isDifferential({ownership:3,start:0.9,mins:80,xp:5}));
ok("gate rejects bench player",!M.isDifferential({ownership:1,start:0.2,mins:15,xp:2}));
ok("gate rejects high ownership",!M.isDifferential({ownership:25,start:0.95,mins:85,xp:7}));
ok("gate rejects zero xp",!M.isDifferential({ownership:2,start:0.9,mins:80,xp:0}));

// Synthetic core: ranking order + buildPredictions shape
function fakeCore(){
  const teams={},players={},fixturesByTeam={};
  for(let i=1;i<=4;i++){teams[i]={id:i,name:"Team"+i,short_name:"T"+i,gf90:1.4,ga90:1.3};fixturesByTeam[i]=[];}
  const fixtures=[];
  for(let gw=1;gw<=6;gw++){
    fixtures.push({id:gw*2-1,event:gw,team_h:1,team_a:2,team_h_score:2,team_a_score:1,finished:true,team_h_difficulty:3,team_a_difficulty:3,kickoff_time:"2026-01-01T00:00:00Z"});
    fixtures.push({id:gw*2,event:gw,team_h:3,team_a:4,team_h_score:1,team_a_score:1,finished:true,team_h_difficulty:3,team_a_difficulty:3,kickoff_time:"2026-01-01T00:00:00Z"});
  }
  fixtures.push({id:99,event:7,team_h:1,team_a:3,team_h_score:null,team_a_score:null,team_h_difficulty:2,team_a_difficulty:4,kickoff_time:"2026-01-08T00:00:00Z"});
  fixtures.push({id:100,event:7,team_h:2,team_a:4,team_h_score:null,team_a_score:null,team_h_difficulty:3,team_a_difficulty:3,kickoff_time:"2026-01-08T00:00:00Z"});
  fixtures.forEach(f=>{fixturesByTeam[f.team_h].push(f);fixturesByTeam[f.team_a].push(f);});
  const mk=(id,team,type,xg,xa,own,starts=6,minutes=520)=>({id,team,element_type:type,web_name:"P"+id,
    status:"a",chance_of_playing_next_round:null,starts,minutes,expected_goals:xg,expected_assists:xa,
    expected_goals_conceded:7,defensive_contribution:40,bonus:6,saves:0,form:5,points_per_game:5,
    now_cost:80,selected_by_percent:own,photo:"p"+id+".jpg",
    penalties_order:null,corners_and_indirect_freekicks_order:null,direct_freekicks_order:null});
  [mk(1,1,4,5.5,1.5,40),mk(2,1,3,2.0,3.5,3),mk(3,3,4,4.0,1.0,8),mk(4,2,2,0.5,0.8,2),
   mk(5,4,1,0.0,0.1,1),mk(6,1,3,0.2,0.2,0.5,0,20)].forEach(p=>players[p.id]=p);
  return{teams,players,fixturesByTeam,current:{id:6},next:{id:7,deadline_time:"2026-01-08T11:00:00Z"},
    gwPlayed:6,at:"2026-01-02T00:00:00Z",stale:false};
}
const pred=M.buildPredictions(fakeCore());
ok("fixtures for next GW only",pred.fixtures.length===2&&pred.gw===7);
ok("fixture probs present",pred.fixtures.every(f=>f.homeProb>=0&&f.over35>=0&&f.scorersH.length>0));
ok("topGoal sorted desc",pred.topGoal.every((p,i,a)=>i===0||a[i-1].goal>=p.goal));
ok("topXp sorted desc",pred.topXp.every((p,i,a)=>i===0||a[i-1].xp>=p.xp));
ok("captains sorted desc",pred.captains.every((p,i,a)=>i===0||a[i-1].xp>=p.xp));
ok("differentials pass gate",pred.differentials.every(p=>p.ownership<10&&p.start>=0.55));
ok("differentials sorted by score",pred.differentials.every((p,i,a)=>i===0||a[i-1].diffScore>=p.diffScore));
ok("bench player not a differential",!pred.differentials.some(p=>p.id===6));
ok("clean sheets sorted desc, 4 teams",pred.cleanSheets.length===4&&
  pred.cleanSheets.every((c,i,a)=>i===0||a[i-1].cs>=c.cs));
ok("goal/assist probs in [0,1]",pred.players.every(p=>p.goal>=0&&p.goal<=1&&p.assist>=0&&p.assist<=1));
ok("backtest present",pred.backtest.matches>0&&pred.backtest.logLoss>0);

// Head-to-head: name mapping incl. promoted clubs and FPL short names
const plTeams=[{id:1,name:"Arsenal"},{id:131,name:"Brighton & Hove Albion"},
  {id:21,name:"Tottenham Hotspur"},{id:15,name:"Nottingham Forest"},
  {id:11,name:"Manchester City"},{id:12,name:"Manchester United"},
  {id:9,name:"Leeds United"},{id:5,name:"Coventry City"},
  {id:41,name:"Hull City"},{id:8,name:"Ipswich Town"}];
ok("h2h map Brighton",M.mapPlTeamId("Brighton",plTeams)===131);
ok("h2h map Spurs",M.mapPlTeamId("Spurs",plTeams)===21);
ok("h2h map Nott'm Forest",M.mapPlTeamId("Nott'm Forest",plTeams)===15);
ok("h2h map Man City/Utd",M.mapPlTeamId("Man City",plTeams)===11&&M.mapPlTeamId("Man Utd",plTeams)===12);
ok("h2h map Leeds",M.mapPlTeamId("Leeds",plTeams)===9);
ok("h2h map promoted Coventry/Hull/Ipswich",
  M.mapPlTeamId("Coventry City",plTeams)===5&&M.mapPlTeamId("Hull City",plTeams)===41&&
  M.mapPlTeamId("Ipswich Town",plTeams)===8);
ok("h2h map unknown -> null",M.mapPlTeamId("Real Madrid",plTeams)===null);

// Head-to-head: filtering to opponent only + summary counts
const plMatch=(hId,hName,hs,aId,aName,as,season,millis)=>({
  kickoff:{millis,label:"x"},gameweek:{compSeason:{label:"English Premier League Season "+season}},
  teams:[{team:{id:hId,name:hName},score:hs},{team:{id:aId,name:aName},score:as}]});
const content=[
  plMatch(1,"Arsenal",3,12,"Manchester United",2,"2026/2027",1797784200000),
  plMatch(1,"Arsenal",1,4,"Chelsea",0,"2026/2027",1797000000000), // not opponent
  plMatch(12,"Manchester United",1,1,"Arsenal",1,"2025/2026",1750000000000),
  plMatch(1,"Arsenal",2,12,"Manchester United",0,"2025/2026",1740000000000),
  plMatch(12,"Manchester United",0,1,"Arsenal",2,"2024/2025",1730000000000),
  plMatch(1,"Arsenal",1,12,"Manchester United",3,"2024/2025",1720000000000),
  plMatch(12,"Manchester United",2,1,"Arsenal",2,"2023/2024",1710000000000), // 6th, cut
];
const hh=M.h2hFromFixtures(content,1,12);
ok("h2h keeps last 5 vs opponent only",hh.meetings.length===5&&
  hh.meetings.every(m=>[m.homeId,m.awayId].includes(12)));
ok("h2h newest first + season short",hh.meetings[0].season==="2026/27"&&
  hh.meetings[0].date==="2026-12-20");
ok("h2h summary W/D/L from home view",hh.summary.homeWins===3&&hh.summary.draws===1&&hh.summary.awayWins===1);
ok("h2h summary goals",hh.summary.homeGoals===9&&hh.summary.awayGoals===6);
ok("h2h summary BTTS/Over2.5",hh.summary.btts===3&&hh.summary.over25===2);
ok("h2h source labelled",hh.source==="Premier League");

// Reliability: capped at medium, low when <5 or span >3 seasons
ok("reliability 5 meetings/3 seasons = medium (never high)",
  hh.reliability.level==="medium"&&hh.reliability.meetings===5&&hh.reliability.seasonsSpanned===3);
const few=M.h2hFromFixtures(content.slice(0,3),1,12);
ok("reliability <5 meetings = low",few.reliability.level==="low"&&few.summary.played===2);
const spread=M.h2hReliability([{season:"2026/27"},{season:"2025/26"},{season:"2024/25"},
  {season:"2023/24"},{season:"2022/23"}]);
ok("reliability 5 meetings/5 seasons = low",spread.level==="low"&&spread.seasonsSpanned===5&&
  spread.oldestSeason==="2022/23"&&spread.newestSeason==="2026/27");
const ancient=M.h2hReliability([{season:"2000/01"},{season:"2000/01"},{season:"1999/00"},
  {season:"1999/00"},{season:"1998/99"}]);
ok("reliability ancient sample = low",ancient.level==="low");
const none=M.h2hFromFixtures([],1,12);
ok("h2h empty state data",none.meetings.length===0&&none.summary.played===0&&
  none.reliability.level==="none");

// Failure fallback: attachH2h leaves h2h null and never throws
const h2hSrc=src.split("/*H2H-START*/")[1].split("/*H2H-END*/")[0];
const mkAttach=fetchJson=>new Function("fetchJson","mapPlTeamId","h2hFromFixtures",
  h2hSrc+";return attachH2h;")(fetchJson,M.mapPlTeamId,M.h2hFromFixtures);
const predFail={fixtures:[{home:"Arsenal",away:"Chelsea"}]};
await mkAttach(async()=>{throw new Error("PL down");})(predFail,null);
ok("h2h failure fallback -> null, page data intact",predFail.fixtures[0].h2h===null);
const predOk={fixtures:[{home:"Arsenal",away:"Man Utd",homeProb:0.5}]};
await mkAttach(async url=>url.includes("compseasons")
  ?{data:{content:[{id:841}]}}
  :url.includes("/teams?")?{data:{content:plTeams}}
  :{data:{content}})(predOk,null);
ok("h2h attach success",predOk.fixtures[0].h2h.meetings.length===5);

// Model numbers unchanged by H2H: buildPredictions is deterministic and
// carries no h2h; attaching history must not move any probability/xP.
const pred2=M.buildPredictions(fakeCore());
ok("model deterministic, no h2h in buildPredictions",
  JSON.stringify(pred.fixtures.map(f=>[f.homeProb,f.draw,f.awayProb,f.xgH,f.xgA]))===
  JSON.stringify(pred2.fixtures.map(f=>[f.homeProb,f.draw,f.awayProb,f.xgH,f.xgA]))&&
  pred.fixtures.every(f=>!("h2h" in f)));

// Measurement V1: version, all players, breakdown/pPlay/p60 additive fields
ok("model version present",pred.modelVersion===M.MODEL_VERSION&&!!pred.modelVersion);
ok("allPlayers covers every player",pred.allPlayers.length===6);
ok("players carry breakdown+pPlay+p60",pred.allPlayers.every(p=>p.breakdown&&p.pPlay!=null&&p.p60!=null&&p.p60<=p.pPlay+0.011));
// Unified minutes: expectedMinutes uses player's own minutes-per-start
const mp={sp:1,pSub:0};
ok("expectedMinutes 90-min starter",M.expectedMinutes({starts:10,minutes:900},mp)===90);
ok("expectedMinutes 60-min starter",M.expectedMinutes({starts:10,minutes:600},mp)===60);
ok("expectedMinutes sub only",M.expectedMinutes({starts:0,minutes:0},{sp:0,pSub:0.5})===8);
// Calibration fingerprint: same totals, different distribution -> different key,
// so memo must not serve stale calibration (results swapped between fixtures)
const coreA=fakeCore(),coreB=fakeCore();
const swap=c=>{const fs=Object.values(c.fixturesByTeam).flat().filter(f=>f.event===1);
  const seen=new Set();fs.forEach(f=>{if(seen.has(f.id))return;seen.add(f.id);
    const t=f.team_h_score;f.team_h_score=f.team_a_score;f.team_a_score=t;});};
swap(coreB);
const calA=M.calibration(coreA),calB=M.calibration(coreB);
ok("calibration recomputes after score change (no stale memo object)",calA!==calB);

console.log(`\n${pass} passed, ${fail} failed (pre-integrity)`);

// ---- Integrity fixes (Antigravity review) ----
// Raw probabilities: full precision, sum to 1; display version rounded.
for(const[lh,la,rho]of[[1.85,1.1,-0.1],[4.5,0.5,-0.16],[0.6,2.4,0]]){
  const raw=M.matchProbsRaw(lh,la,rho);
  ok(`raw W/D/L sums to 1 (${lh},${la})`,Math.abs(raw.home+raw.draw+raw.away-1)<1e-9);
}
ok("display probs rounded to 2dp",M.matchProbs(1.85,1.1,-0.1).home===Math.round(M.matchProbsRaw(1.85,1.1,-0.1).home*100)/100);
// Exact Poisson floor expectations vs direct series
const series=(lam,d)=>{let s=0;for(let k=d;k<=80;k++){let f=1;for(let i=2;i<=k;i++)f*=i;
  s+=Math.floor(k/d)*Math.exp(-lam)*Math.pow(lam,k)/f;}return s;};
for(const lam of[0.5,1.0,1.35,2.0,3.0])
  ok(`E[floor(GC/2)] exact lam=${lam}`,Math.abs(M.poissonFloorExpectation(lam,2)-series(lam,2))<1e-9);
for(const mu of[1.0,2.0,3.0,4.5])
  ok(`E[floor(saves/3)] exact mu=${mu}`,Math.abs(M.poissonFloorExpectation(mu,3)-series(mu,3))<1e-9);
ok("GC deduction at lam=1.35 ~0.442 (was 0.123)",near(M.poissonFloorExpectation(1.35,2),0.442,0.005));
// isFinishedFixture gate
ok("isFinishedFixture requires finished===true",
  M.isFinishedFixture({finished:true,team_h_score:0,team_a_score:0})&&
  !M.isFinishedFixture({finished:false,team_h_score:0,team_a_score:0})&&
  !M.isFinishedFixture({team_h_score:2,team_a_score:1})&&
  !M.isFinishedFixture({finished:true,team_h_score:null,team_a_score:null}));
// In-progress fixtures excluded from backtest
{
  const fin=[];let fid=1;
  for(let gw=1;gw<=12;gw++){fin.push({id:fid++,event:gw,team_h:1,team_a:2,team_h_score:3,team_a_score:0,finished:true});
    fin.push({id:fid++,event:gw,team_h:2,team_a:1,team_h_score:0,team_a_score:2,finished:true});}
  const withLive=[...fin];
  for(let i=0;i<10;i++)withLive.push({id:fid++,event:13,team_h:1,team_a:2,team_h_score:0,team_a_score:0,finished:false});
  const a=M.backtestMatches(fin),b=M.backtestMatches(withLive);
  ok("in-progress 0-0 excluded from backtest",a.matches===b.matches&&a.logLossRaw===b.logLossRaw&&a.rpsRaw===b.rpsRaw);
}
// adopted=false returns Poisson params/metrics, not rejected DC (seed 6 dataset:
// DC log loss better, RPS worse -> rejected)
{
  let s=6;const rnd=()=>{s=(s*1103515245+12345)%2147483648;return s/2147483648;};
  const strength=[0,1.6,1.2,0.9,0.7],fx=[];let id=1;
  const pois=l=>{let k=0,p=Math.exp(-l),c=p,u=rnd();while(u>c){k++;p*=l/k;c+=p;}return k;};
  for(let gw=1;gw<=14;gw++)for(let h=1;h<=4;h++)for(let a=1;a<=4;a++){if(h===a)continue;
    fx.push({id:id++,event:gw,team_h:h,team_a:a,finished:true,
      team_h_score:pois(strength[h]/strength[a]*1.35),
      team_a_score:pois(strength[a]/strength[h]*1.1)});}
  const bt=M.backtestMatches(fx);
  ok("adopted=false case constructed",bt.adopted===false&&bt.dcLogLoss<bt.oldLogLoss);
  ok("adopted=false metrics are Poisson's",bt.model==="poisson"&&bt.rho===0&&
    bt.logLoss===bt.oldLogLoss&&bt.rps===bt.oldRps);
}
// xpFor: unified shape, DGW cap, saves shrinkage, minutes cap
{
  const teams={1:{short_name:"AAA",gf90:1.3,ga90:1.3},2:{short_name:"BBB",gf90:1.3,ga90:1.3}};
  const one={1:[{event:17,team_h:1,team_a:2,team_h_difficulty:3,team_a_difficulty:3}]};
  const shape=x=>x.breakdown&&"pSub"in x&&"pPlay"in x&&"p60"in x&&"newsImpact"in x;
  const inj={id:1,team:1,element_type:3,starts:10,minutes:800,status:"i",chance_of_playing_next_round:0,
    expected_goals:2,expected_assists:2,expected_goals_conceded:10,defensive_contribution:20,bonus:5,saves:0,form:5,points_per_game:5};
  ok("xpFor injured shape unified",shape(M.xpFor(inj,one,teams,17,null,16,"en"))&&M.xpFor(inj,one,teams,17,null,16,"en").xp===0);
  ok("xpFor no-fixture shape unified",shape(M.xpFor(inj,{1:[]},teams,17,null,16,"en")));
  const star={id:2,team:1,element_type:4,starts:16,minutes:1440,status:"a",chance_of_playing_next_round:100,
    expected_goals:16,expected_assists:6,expected_goals_conceded:10,defensive_contribution:20,bonus:16,saves:0,form:8,points_per_game:8,
    penalties_order:1,corners_and_indirect_freekicks_order:1,direct_freekicks_order:1};
  const dgw={1:[{event:17,team_h:1,team_a:2,team_h_difficulty:1,team_a_difficulty:5},
                {event:17,team_h:2,team_a:1,team_h_difficulty:5,team_a_difficulty:1}]};
  const dx=M.xpFor(star,dgw,teams,17,null,16,"en");
  ok("DGW xp can exceed 14",dx.xp>14);
  const gkSub={id:3,team:1,element_type:1,starts:0,minutes:10,status:"a",chance_of_playing_next_round:100,
    expected_goals:0,expected_assists:0,expected_goals_conceded:1,defensive_contribution:0,bonus:0,saves:2,form:0,points_per_game:0};
  const gx=M.xpFor(gkSub,one,teams,17,null,16,"en");
  ok("backup GK saves shrunk (no phantom saves xP)",gx.breakdown.saves<0.5);
  ok("expectedMinutes capped at 90",M.expectedMinutes({starts:1,minutes:1000},{sp:0.99,pSub:0.5})<=90);
}
// fetch signature + edge-cache waitUntil actually invoked (mock ctx/cache)
ok("fetch signature is (request,env,ctx)",/async fetch\(request,env,ctx\)/.test(src));
ok("stale core retries after ~45s not 5min",src.includes("core.stale?255000:0"));
{
  const fjSrc=src.split("let lastGood=new Map();")[1].split("/* ---- Head-to-head fetch")[0];
  let putCalled=false,waitCalled=false;
  const mockCache={match:async()=>null,put:async()=>{putCalled=true;}};
  const mockFetch=async()=>({ok:true,json:async()=>({hello:1})});
  const fetchJson=new Function("fetch","caches","Request","Response","AbortController",
    "let lastGood=new Map();"+fjSrc+";return fetchJson;")(
    mockFetch,{default:mockCache},Request,Response,AbortController);
  const ctx={waitUntil:p=>{waitCalled=true;return p;}};
  const r=await fetchJson("https://example.test/data",ctx);
  ok("fetchJson returns data + waitUntil cache.put invoked",r.data.hello===1&&waitCalled&&putCalled);
}
console.log(`\nINTEGRITY: ${pass} passed, ${fail} failed`);
process.exit(fail?1:0);
