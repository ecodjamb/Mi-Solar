import { rest } from './archive.js';
import { ESP1_MAX_AGE_MS, ESP1_REPORT_MS, isTelemetryFresh } from '../src/utils/telemetryFreshness.js';

export const ESP1_LIVE_MS = ESP1_MAX_AGE_MS;
export const ESP1_SITES = ['arrayan','puerto-montt'];
const bounded = (value,min,max) => Number.isFinite(value) && value>=min && value<=max;
const readTriplet = fields => {
  if (fields.length!==3 || !fields.every(x=>/^\d{1,5}(?:\.\d{1,3})?$/.test(x))) return null;
  const [amps,volts,watts]=fields.map(Number);
  return bounded(amps,0,500)&&bounded(volts,0,800)&&bounded(watts,0,50_000) ? {amps,volts,watts} : null;
};
const tokens = value => typeof value==='string' && value.trim() ? value.trim().split(/ +/) : [];

export function liveEsp1Sample(row,site,now=Date.now()){
  if (!ESP1_SITES.includes(site)||row?.installation!==site) return null;
  const stamp=Date.parse(row.sampled_at||'');
  if (!isTelemetryFresh('esp1',stamp,now)) return null;
  const d=row.decoded||{};
  if (!bounded(d.outputActiveW,0,50_000)||!bounded(d.batteryVoltageV,5,120)) return null;
  const data={currentTime:new Date(stamp).toISOString(),telemetrySource:'esp1',acOutputActivePowerTotal:d.outputActiveW,batteryVoltage:d.batteryVoltageV};
  for(const [out,key,min,max] of [
    ['acOutputApparentPowerTotal','outputApparentVA',0,60_000],['acOutputVoltage','outputVoltageV',0,300],
    ['acOutputFrequency','outputFrequencyHz',0,70],['gridVoltage','gridVoltageV',0,300],
    ['gridFrequency','gridFrequencyHz',0,70],['inverterTemperature','heatsinkTempC',-40,150]
  ]) if(bounded(d[key],min,max)) data[out]=d[key];
  if(bounded(d.batteryChargeA,0,999)) {data.batteryChargingPower=d.batteryChargeA*d.batteryVoltageV; if(site==='puerto-montt')data.batteryChargeCurrent=d.batteryChargeA;}
  if(bounded(d.batteryDischargeA,0,999)) {data.batteryDischargingPower=d.batteryDischargeA*d.batteryVoltageV; if(site==='puerto-montt')data.batteryDischargeCurrent=d.batteryDischargeA;}
  if(site==='arrayan'&&bounded(d.batteryPercent,0,100)) data.batteryCapacity=d.batteryPercent;
  if(/^[A-Z]$/.test(row.frames?.QMOD||''))data.workMode=row.frames.QMOD;
  const base=tokens(row.frames?.QPIGS), dual=tokens(row.frames?.QPIGS2);
  const first=dual.length===6&&readTriplet(dual.slice(0,3));
  const second=dual.length===6&&readTriplet(dual.slice(3,6));
  const pv1=first&&second?first:readTriplet([base[12],base[13],base[19]]);
  const pv2=first&&second?second:dual.length===9&&dual[0]==='1'&&/^1[01]{7}$/.test(dual[8])
    ? readTriplet([dual[3],dual[2],dual[4]]) : null;
  if(pv1)Object.assign(data,{pvInputPower1:pv1.watts,pvInputVoltage1:pv1.volts,pvInputCurrent1:pv1.amps});
  if(site==='arrayan'&&pv2)Object.assign(data,{pvInputPower2:pv2.watts,pvInputVoltage2:pv2.volts,pvInputCurrent2:pv2.amps});
  // No grid watts in this PI30 reply. Never expose raw frames or the Voltronic
  // SOC as the Puerto Montt energy-model SOC in the public response.
  return {sampledAt:data.currentTime,realtime:data};
}

export async function esp1LiveFeed(now=Date.now(),read=rest){
  const floor=encodeURIComponent(new Date(now-ESP1_LIVE_MS).toISOString());
  const ceiling=encodeURIComponent(new Date(now+2500).toISOString());
  const rows=await read(`esp1_live_latest?sampled_at=gte.${floor}&sampled_at=lte.${ceiling}&select=installation,sampled_at,realtime&limit=2`);
  const entries=ESP1_SITES.map(site=>{
    const row=(rows||[]).find(row=>row.installation===site&&row.realtime?.telemetrySource==='esp1'&&isTelemetryFresh('esp1',row.sampled_at,now));
    return [site,row?{sampledAt:row.sampled_at,realtime:row.realtime}:null];
  });
  return {source:'esp1',refreshAfterSeconds:ESP1_REPORT_MS/1000,staleAfterSeconds:ESP1_LIVE_MS/1000,sites:Object.fromEntries(entries)};
}

export function esp1PublicConfig(env=process.env){
  const key=env.SUPABASE_PUBLISHABLE_KEY?.trim();
  const origin=env.SUPABASE_URL?.trim()?.replace(/\/$/,'');
  if(!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(origin||'')||!key)return {direct:false};
  let anonJwt=false;
  if(/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key)){
    try {anonJwt=JSON.parse(Buffer.from(key.split('.')[1],'base64url').toString()).role==='anon';} catch {}
  }
  if(!anonJwt&&!/^sb_publishable_[A-Za-z0-9_-]+$/.test(key))return {direct:false};
  return {direct:true,url:`${origin}/rest/v1/esp1_live_latest?select=installation,sampled_at,realtime&limit=2`,key};
}
