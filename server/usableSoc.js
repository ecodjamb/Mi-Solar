// Puerto Montt only. Keep the physical balance below the reserve so that
// recharging after a deep discharge cannot create fictitious usable energy.
export const PM_CAPACITY_WH = 11520;
export const PM_RESERVE_WH = 2304;
export const PM_USABLE_WH = PM_CAPACITY_WH - PM_RESERVE_WH;
export const PM_CHARGE_EFFICIENCY = .95;
export const PM_SOC_VERSION = '4.0.0';
export const ESP_INTERVAL_MS = 15000;
export const ISOLAR_INTERVAL_MS = 10 * 60000;
const MIN = 60000, HOUR = 3600000;
const finite = x => typeof x === 'number' && Number.isFinite(x);
const bounded = (x,a,b) => finite(x) && x>=a && x<=b;
const clamp = (x,a,b) => Math.max(a,Math.min(b,x));
const iso = t => new Date(t).toISOString();
const tz = 'America/Santiago';
const hourFmt = new Intl.DateTimeFormat('en-GB',{hour:'2-digit',hourCycle:'h23',timeZone:tz});
const localDay = new Intl.DateTimeFormat('en-CA',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit'});
const period = t => {const h=Number(hourFmt.format(t));return h>=20||h<8?'night':'day';};

export function usablePercent(gross) {
  return finite(gross) ? clamp((gross-PM_RESERVE_WH)/PM_USABLE_WH*100,0,100) : null;
}
export function displayedPercent(value) {
  // A rounded estimate below the ceiling must never look like a confirmed full bank.
  return finite(value) ? value === 100 ? 100 : Math.min(99, Math.round(clamp(value,0,100))) : null;
}

// Compact stored sample: [epoch ms, voltage, charge A, discharge A, PV W,
// house W, grid V, charger stage]. Never coerce a missing value to zero.
export function validSocPoint(p) {
  return Array.isArray(p) && bounded(p[0],1700000000000,4102444800000) &&
    bounded(p[1],18,33) && bounded(p[2],0,130) && bounded(p[3],0,400) &&
    !(p[2]>0 && p[3]>0);
}
export function isolarSocPoint(c) {
  const b=c?.battery, time=Date.parse(c?.time?.sampled_at_utc);
  if(!b || c?.time?.timestamp_valid===false || c?.quality?.energy_balance?.status==='inconsistent' || c?.quality?.battery_conflict) return null;
  let charge=b.charge_current, discharge=b.discharge_current;
  if(!finite(charge)||!finite(discharge)){
    // Only direct signed current can supply the missing directions; never
    // reinterpret a current derived from reported power as measured current.
    if(!finite(b.current)||c?.quality?.derived?.includes('battery.current_when_missing')) return null;
    charge=Math.max(0,-b.current);discharge=Math.max(0,b.current);
  }
  const p=[time,b.voltage,charge,discharge,c.pv?.total_power??null,c.load?.active_power??null,c.grid?.voltage??null,c.inverter?.charger_stage??null];
  return validSocPoint(p)?p:null;
}

function points(rows) {
  const byTime=new Map();
  for(const p of rows||[]){
    if(!validSocPoint(p))continue;
    if(!byTime.has(p[0]))byTime.set(p[0],p);
    else {
      const old=byTime.get(p[0]);
      // Different physical readings with one timestamp are ambiguous.
      if(old && JSON.stringify(old.slice(1,4))!==JSON.stringify(p.slice(1,4)))byTime.set(p[0],null);
    }
  }
  return [...byTime.values()].filter(Boolean).sort((a,b)=>a[0]-b[0]);
}
function segments(rows,max,source) {
  const p=points(rows), result=[];
  for(let i=1;i<p.length;i++){
    const a=p[i-1],b=p[i];
    if(b[0]-a[0]>max)continue;
    result.push({a,b,start:a[0],end:b[0],source});
  }
  return result;
}
const watts=p=>p[1]*(p[2]-p[3]);
const interp=(s,t)=>watts(s.a)+(watts(s.b)-watts(s.a))*(t-s.start)/(s.end-s.start);
const floatSample=p=>Math.abs(p[1]-27.4)<=.050000001 && p[2]===0 && p[3]===0 &&
  (p[7]==='float'||(finite(p[4])&&finite(p[5])&&p[4]>=p[5]+20)||(finite(p[6])&&p[6]>100));
const positive=(a,b,ms)=>{
  if(a<=0&&b<=0)return 0;
  if(a>=0&&b>=0)return (a+b)/2*ms/HOUR;
  const v=Math.max(a,b);
  return v*v/Math.abs(a-b)/2*ms/HOUR;
};
export function gapWatts(state,t) {
  const base=state.profile?.[period(t)] || 200;
  const recent=state.lastDischargeAt!=null&&t-state.lastDischargeAt<=24*HOUR?state.lastDischargeW||0:0;
  return Math.min(5500,Math.max(200,base,recent)*1.3);
}
function freshDay(s,t) {
  const d=localDay.format(t);
  if(s.day!==d){s.day=d;s.todayInWh=0;s.todayOutWh=0;s.todayEstimatedWh=0;}
}
function apply(s,start,end,segment) {
  const ms=end-start;
  freshDay(s,start);
  if(!segment){
    const out=gapWatts(s,start)*ms/HOUR;
    s.grossWh=clamp(s.grossWh-out,0,PM_CAPACITY_WH);
    s.gapMs+=ms;s.estimatedWh+=out;s.todayEstimatedWh+=out;
    s.floatMs=0;s.source='estimated';s.power=null;
    s.discharged=true;s.chargedAfterDischargeWh=0;
    return;
  }
  const a=interp(segment,start),b=interp(segment,end);
  const charge=positive(a,b,ms),out=positive(-a,-b,ms);
  // Respect the direction across a zero crossing and apply losses once.
  s.grossWh=a>=0
    ?clamp(Math.min(PM_CAPACITY_WH,s.grossWh+charge*PM_CHARGE_EFFICIENCY)-out,0,PM_CAPACITY_WH)
    :clamp(Math.max(0,s.grossWh-out)+charge*PM_CHARGE_EFFICIENCY,0,PM_CAPACITY_WH);
  s.inWh+=charge;s.outWh+=out;s.todayInWh+=charge;s.todayOutWh+=out;
  s.totalInWh+=charge;s.totalOutWh+=out;
  s[segment.source==='esp1'?'espMs':'isoMs']+=ms;
  s.source=segment.source;s.lastObservedAt=end;s.power=b;s.voltage=segment.b[1];
  if(out>0){
    s.discharged=true;s.chargedAfterDischargeWh=Math.max(0,s.chargedAfterDischargeWh+charge-out);
    const w=out*HOUR/ms, k=period(start), alpha=1-Math.exp(-ms/(30*MIN));
    s.lastDischargeAt=end;s.lastDischargeW=w;
    s.profile[k]=s.profile[k] ? s.profile[k]+alpha*(w-s.profile[k]) : w;
  }else if(s.discharged){s.chargedAfterDischargeWh+=charge;}
  // Require sustained real float with charging evidence. An isolated 0 A
  // reading, a power interruption, or an estimate cannot recalibrate SOC.
  if(floatSample(segment.a)&&floatSample(segment.b)&&a===0&&b===0){
    s.floatMs+=ms;
    if(s.floatMs>=10*MIN && s.discharged && s.chargedAfterDischargeWh>=10){
      s.grossWh=PM_CAPACITY_WH;s.anchorAt=end;s.fullConfirmedAt=end;s.syncCount++;
      s.inWh=0;s.outWh=0;s.estimatedWh=0;s.espMs=0;s.isoMs=0;s.gapMs=0;
      s.discharged=false;s.chargedAfterDischargeWh=0;
    }
  }else{s.floatMs=0;}
}

// One deterministic interval partition. ESP1 wins only where a pair of
// real timestamps covers the interval. iSolar fills uncovered intervals;
// an unobserved interval is estimated, never credited with solar charge.
export function calculateSocCheckpoints(base,esp,solar,target) {
  if(!base||!finite(base.at)||!bounded(base.grossWh,0,PM_CAPACITY_WH)||!finite(target)||target<=base.at)return [];
  const s={...base,profile:{...base.profile}};
  const e=segments(esp,ESP_INTERVAL_MS,'esp1'),i=segments(solar,ISOLAR_INTERVAL_MS,'isolar');
  const cuts=new Set([base.at,target]);
  for(const seg of [...e,...i]){
    if(seg.start>base.at&&seg.start<target)cuts.add(seg.start);
    if(seg.end>base.at&&seg.end<target)cuts.add(seg.end);
  }
  for(let t=Math.floor(base.at/MIN)*MIN+MIN;t<target;t+=MIN)cuts.add(t);
  const ordered=[...cuts].sort((a,b)=>a-b);
  let ep=0,ip=0;
  const output=[];
  for(let n=1;n<ordered.length;n++){
    const a=ordered[n-1],b=ordered[n];
    while(ep<e.length&&e[ep].end<=a)ep++;
    while(ip<i.length&&i[ip].end<=a)ip++;
    const covers=x=>x&&x.start<=a&&x.end>=b;
    apply(s,a,b,covers(e[ep])?e[ep]:covers(i[ip])?i[ip]:null);
    s.at=b;
    if(b%MIN===0||b===target)output.push({...s,profile:{...s.profile}});
  }
  return output;
}

export function projectUsefulSoc(s,now=Date.now(),historical=false) {
  if(!s||!finite(s.grossWh))return null;
  // Runtime outage projection is not persisted: it is replaced, rather than
  // added again, when real samples or a durable gap calculation arrive.
  const openMs=!historical&&now-s.at>2*MIN?Math.max(0,now-s.at):0;
  const provisionalWh=openMs?gapWatts(s,s.at)*openMs/HOUR:0;
  const gross=clamp(s.grossWh-provisionalWh,0,PM_CAPACITY_WH);
  const available=Math.max(0,gross-PM_RESERVE_WH);
  const soc=usablePercent(gross), stale=openMs>0||(!historical&&now-(s.lastObservedAt??0)>ISOLAR_INTERVAL_MS);
  const fullConfirmed=soc===100 && !stale && !s.discharged &&
    finite(s.fullConfirmedAt) && s.fullConfirmedAt===s.anchorAt;
  const displayedSoc=fullConfirmed?100:Math.min(99,displayedPercent(soc));
  const quality=stale?'low':s.gapMs>0?'estimated':s.isoMs>0?'medium':'high';
  const power=s.power;
  return {batterySoc:displayedSoc,batterySocCalculated:displayedSoc,batteryDisplaySoc:displayedSoc,batteryDisplaySocMethod:'wh',
    batterySocFullConfirmed:fullConfirmed,
    batterySocVersion:PM_SOC_VERSION,batterySocScale:'usable',batteryEnergySoc:displayedSoc,
    batteryDisplayEnergyAvailableWh:available,batteryDisplayEnergyRemainingWh:gross,
    batteryEnergyRemainingWh:gross,batteryEnergyAvailableWh:available,batteryEnergyReferenceWh:PM_USABLE_WH,
    batteryCapacityWh:PM_CAPACITY_WH,batteryUsableCapacityWh:PM_USABLE_WH,
    batteryRemainingWh:gross,batteryRemainingAh:gross/25.6,batteryAvailableWh:available,
    batteryEnergyChargeEfficiency:PM_CHARGE_EFFICIENCY,
    batteryEnergyEnteredWh:s.inWh,batteryEnergyDeliveredWh:s.outWh,
    batteryCycleChargeWh:s.inWh,batteryCycleDischargeWh:s.outWh,
    batteryTotalChargeWh:s.totalInWh,batteryTotalDischargeWh:s.totalOutWh,
    batteryTodayChargeWh:s.day===localDay.format(historical?s.at:now)?s.todayInWh:null,batteryTodayDischargeWh:s.day===localDay.format(historical?s.at:now)?s.todayOutWh:null,
    batteryEnergyObservedMinutes:(s.espMs+s.isoMs)/MIN,batteryEnergyMissingMinutes:(s.gapMs+openMs)/MIN,
    batteryEnergyGapEstimatedWh:s.estimatedWh+provisionalWh,batteryEnergyGapFilledMinutes:(s.gapMs+openMs)/MIN,
    batteryEnergyGapUnfilledMinutes:0,batteryDisplayEnergyIncomplete:s.gapMs+openMs>0,
    batteryDisplayGapEstimatedWh:s.estimatedWh+provisionalWh,batteryDisplayGapProvisional:openMs>0,
    batteryEnergyGapProvisional:openMs>0,batteryEnergyGapAutonomyMinutes:openMs?Math.floor(available/gapWatts(s,s.at)*60):null,
    batteryEnergyStatus:stale?'stale':s.gapMs>0?'incomplete':'tracking',
    batteryEnergyEstimatedPowerMinutes:s.gapMs/MIN,batteryEnergySince:iso(s.anchorAt),
    batteryFloatBaseAt:iso(s.anchorAt),batterySocLastCalibration:iso(s.anchorAt),
    batterySocLastUpdate:iso(s.at),batterySocSource:stale?'estimated':s.source,
    batterySocConfidence:quality,batterySocMethod:'energy-usable',batteryDataStale:stale,
    batterySocLevel:soc>=90?'very-high':soc>=70?'high':soc>=40?'medium':soc>=20?'low':soc>=10?'very-low':'critical',batterySocWarning:soc<30,batterySocColor:soc<10?'dark-red':soc<30?'red':soc<40?'orange':soc<70?'yellow':'green',
    batteryLow:soc<=25,batteryCritical:soc<=10,
    batteryAutonomyMinutes:!stale&&power<-30?Math.round(available/-power*60):null,
    batteryAutonomy15Minutes:null,batteryAutonomy60Minutes:null,
    batteryState:stale?'unknown':power>0?'charging':power<0?'discharging':'unknown',
    batterySocPendingCalibration:false,batterySocPendingSynchronization:false,
    batteryFloatState:s.floatMs>=10*MIN?'float-confirmed':power>0?'charging':power<0?'discharging':'insufficient',
    batteryFloatMinutes:s.floatMs/MIN,batteryFloatProgress:Math.min(100,s.floatMs/(10*MIN)*100),
    batterySocSynchronizationCount:s.syncCount,batterySocSynchronizationAgeMinutes:Math.max(0,Math.floor((now-s.anchorAt)/MIN)),
    batterySocCalibrationAgeMinutes:Math.max(0,Math.floor((now-s.anchorAt)/MIN)),batteryFloatMissing:s.floatMs>=10*MIN?[]:['telemetry'],
    batterySocLastSynchronization:{at:iso(s.anchorAt),voltage:27.4,current:0,evidence:'float-tail'},
    batteryVoltage:s.voltage??null,batteryPower:power==null?null:-power,
    batteryEsp1Minutes:s.espMs/MIN,batteryISolarMinutes:s.isoMs/MIN};
}
