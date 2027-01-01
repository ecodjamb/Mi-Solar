import assert from 'node:assert/strict';
import { calculateSocCheckpoints, usablePercent, projectUsefulSoc, displayedPercent, isolarSocPoint, validSocPoint, PM_USABLE_WH } from '../server/usableSoc.js';
import { advanceUsefulSoc } from '../server/usableSocStore.js';
const minute=60000;
const start=Date.parse('2026-12-31T19:00:00Z');
const seed=(grossWh=11520)=>({at:start,grossWh,anchorAt:start,lastObservedAt:start,source:'esp1',power:0,voltage:27.4,
  floatMs:0,discharged:false,chargedAfterDischargeWh:0,syncCount:1,profile:{day:200,night:600},lastDischargeAt:null,lastDischargeW:0,
  inWh:0,outWh:0,estimatedWh:0,espMs:0,isoMs:0,gapMs:0,day:'2026-12-31',todayInWh:0,todayOutWh:0,todayEstimatedWh:0,totalInWh:0,totalOutWh:0});
const point=(offset,charge=0,discharge=0,v=25.6,pv=0,load=300)=>[start+offset,v,charge,discharge,pv,load,0,null];
const samples=(from,to,step,charge,discharge,v=25.6,pv=0,load=300)=>Array.from({length:Math.floor((to-from)/step)+1},(_,n)=>point(from+n*step,charge,discharge,v,pv,load));
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-7,`${a} != ${b}`);
const result=(base,esp,iso,target)=>calculateSocCheckpoints(base,esp,iso,start+target).at(-1);
assert.equal(PM_USABLE_WH,9216);assert.equal(usablePercent(11520),100);assert.equal(usablePercent(2304),0);
assert.equal(usablePercent(6912),50);assert.equal(usablePercent(1000),0);
assert.equal(displayedPercent(61.25),61);assert.equal(displayedPercent(99.9),99);assert.equal(displayedPercent(100),100);
assert.equal(projectUsefulSoc(seed()).batterySocFullConfirmed,false);
assert.equal(projectUsefulSoc(seed(),start).batteryDisplaySoc,99);
// 5-second real intervals, measured watt-hours, no double-count with iSolar.
let esp=samples(0,minute,5000,0,40,25);
let solar=samples(0,minute,minute,0,80,25);
let s=result(seed(),esp,solar,minute);
near(s.outWh,1000/60);near(s.grossWh,11520-1000/60);assert.equal(s.espMs,minute);assert.equal(s.isoMs,0);
assert.equal(s.gapMs,0);assert.equal(projectUsefulSoc(s,s.at).batterySocConfidence,'high');
// Peak caught by ESP1 while slow iSolar sees idle.
s=result(seed(),[point(0),point(5000,0,80,25),point(10000),...samples(15000,minute,5000,0,0)],[point(0),point(minute)],minute);
near(s.outWh,2000*5/3600);
const reversed=result(seed(),[...esp].reverse().concat([esp[1],esp[2]]),solar,minute);
near(reversed.outWh,1000/60);
// Missing/invalid input and same timestamp conflicts must not become zero.
assert.equal(validSocPoint(point(0,0,0,99)),false);
assert.equal(validSocPoint(point(0,300,0)),false);
assert.equal(validSocPoint(point(0,1,1)),false);
s=result(seed(),[point(0),point(5000,0,0,99),point(20000)],solar,minute);
near(s.outWh,2000/60);assert.equal(s.espMs,0);assert.equal(s.isoMs,minute);
assert.equal(projectUsefulSoc(s,s.at).batterySocConfidence,'medium');
s=result(seed(),[point(0),point(10000,0,10),point(10000,0,20),point(20000)],solar,minute);
near(s.outWh,2000/60);assert.equal(s.espMs,0);
// ESP-only + iSolar fills exactly the unobserved portion.
s=result(seed(),samples(0,30000,5000,0,40,25),solar,minute);
near(s.outWh,1000*30/3600+2000*30/3600);assert.equal(s.espMs,30000);assert.equal(s.isoMs,30000);
// Both sources disappear. Estimate nonzero discharge, never invent charge.
s=result(seed(),[],[],minute);near(s.estimatedWh,260/60);assert.equal(s.gapMs,minute);
assert.equal(projectUsefulSoc(s,s.at).batterySocConfidence,'estimated');
assert.equal(projectUsefulSoc(s,s.at+5*minute).batterySocConfidence,'low');
// On replay, replace the estimated interval from the original checkpoint.
const corrected=result(seed(),samples(0,minute,5000,25,0,25),[],minute);
assert.equal(corrected.grossWh,11520);assert.equal(corrected.estimatedWh,0);
assert.equal(corrected.gapMs,0);
const restart=result(s,samples(minute,2*minute,5000,0,0),[],2*minute);
near(restart.grossWh,s.grossWh);near(restart.estimatedWh,s.estimatedWh);
// Reserve is never subtracted twice; it must be physically recovered first.
s=result(seed(1000),samples(0,60*minute,5000,40,0,25),[],60*minute);
near(s.grossWh,1950);assert.equal(projectUsefulSoc(s,s.at).batteryDisplaySoc,0);
const recovered=result(s,samples(60*minute,120*minute,5000,40,0,25),[],120*minute);
near(recovered.grossWh,2900);near(projectUsefulSoc(recovered,recovered.at).batteryDisplayEnergyAvailableWh,596);
// 10 minutes real float after prior charge, not one 0-A sample or a gap.
const float=samples(0,11*minute,5000,0,0,27.4,600,300);
let b={...seed(8000),discharged:true,chargedAfterDischargeWh:0};
s=result(b,float,[],11*minute);assert.equal(s.grossWh,8000);assert.equal(s.syncCount,1);
b={...b,chargedAfterDischargeWh:100};
s=result(b,float,[],minute);assert.equal(s.grossWh,8000);
s=result(b,float,[],11*minute);assert.equal(s.grossWh,11520);assert.equal(s.syncCount,2);
assert.equal(projectUsefulSoc(s,s.at).batteryDisplayEnergyAvailableWh,9216);
assert.equal(projectUsefulSoc(s,s.at).batteryDisplaySoc,100);
assert.equal(projectUsefulSoc(s,s.at).batterySocFullConfirmed,true);
const full=s;
const discharged=result(full,samples(11*minute,12*minute,5000,0,4,27.4),[],12*minute);
assert.equal(projectUsefulSoc(discharged,discharged.at).batteryDisplaySoc,99);
const refilled=result(discharged,samples(12*minute,13*minute,5000,20,0,27.4),[],13*minute);
assert.equal(refilled.grossWh,11520);
assert.equal(projectUsefulSoc(refilled,refilled.at).batteryDisplaySoc,99);
const noVerifiedActuator=result(b,samples(0,11*minute,5000,0,0,28.6,600,300),[],11*minute);
assert.equal(noVerifiedActuator.syncCount,1);
// Signed measured current only; derived or incomplete samples are refused.
const canonical={battery:{voltage:26,charge_current:10,discharge_current:0},time:{sampled_at_utc:new Date(start).toISOString(),timestamp_valid:true},quality:{}};
assert.deepEqual(isolarSocPoint(canonical).slice(0,4),[start,26,10,0]);
assert.equal(isolarSocPoint({...canonical,battery:{voltage:26,current:-10},quality:{derived:['battery.current_when_missing']}}),null);
assert.equal(isolarSocPoint({...canonical,time:{...canonical.time,timestamp_valid:false}}),null);
// The worker sends one immutable batch with CAS and never writes on no work.
const calls=[];
assert.equal(await advanceUsefulSoc(async(path,opts)=>{
  calls.push(path);
  if(path.endsWith('work')) return {revision:7,generation:2,base:seed(),esp, isolar:solar,target:start+minute};
  const b=JSON.parse(opts.body);assert.equal(b.p_revision,7);assert.equal(b.p_generation,2);
  assert.equal(b.p_states.length,1);near(b.p_states[0].outWh,1000/60);return true;
}),true);
assert.equal(calls.length,2);
assert.equal(await advanceUsefulSoc(async()=>null),false);
console.log('SOC útil: ESP1, respaldo, precisión, reserva, reinicio, corrupción, flotación, replay y CAS OK');
