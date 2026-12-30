import { useCallback,useEffect,useRef,useState } from 'react';
import type { Realtime } from '../types';
import { ESP1_REPORT_MS, isTelemetryFresh } from './telemetryFreshness';

type LiveSample={sampledAt:string;realtime:Realtime};
type LiveFeed={source:'esp1';sites:Partial<Record<string,LiveSample|null>>};
type LiveConfig={direct:boolean;url?:string;key?:string};
type LiveRow={installation:string;sampled_at:string;realtime:Realtime};
const cadenceMs=ESP1_REPORT_MS;
let configCache:{value:LiveConfig;expires:number}|null=null;
let configRequest:Promise<LiveConfig>|null=null;
function readConfig(){
  if(configCache&&Date.now()<configCache.expires)return Promise.resolve(configCache.value);
  if(configRequest)return configRequest;
  configRequest=(async()=>{
    let value:LiveConfig={direct:false};
    try{
      const response=await fetch('/api/public/esp1-live-config',{credentials:'omit',signal:AbortSignal.timeout(3_000)});
      if(response.ok){
        const c=await response.json() as LiveConfig;
        if(c.direct&&c.key&&c.url&&/^https:\/\/[a-z0-9-]+\.supabase\.co\/rest\/v1\/esp1_live_latest\?/.test(c.url))value=c;
      }
    }catch{/* The existing public read route remains available as fallback. */}
    configCache={value,expires:Date.now()+(value.direct?300_000:30_000)};
    return value;
  })().finally(()=>{configRequest=null;});
  return configRequest;
}

async function loadFeed():Promise<LiveFeed|null>{
  const config=await readConfig();
  if(config.direct&&config.url&&config.key){
    try{
      const response=await fetch(config.url,{credentials:'omit',cache:'no-store',
        headers:{apikey:config.key},signal:AbortSignal.timeout(3_500)});
      if(response.ok){
        const rows=await response.json() as LiveRow[];
        if(Array.isArray(rows))return {source:'esp1',sites:Object.fromEntries(rows
          .filter(row=>['arrayan','puerto-montt'].includes(row.installation)&&row.realtime?.telemetrySource==='esp1')
          .map(row=>[row.installation,{sampledAt:row.sampled_at,realtime:row.realtime}]))};
      }else if(response.status===401||response.status===403)configCache=null;
    }catch{/* Try the established Vercel route on a direct-read failure. */}
  }
  const response=await fetch('/api/public/esp1-live',{credentials:'omit',signal:AbortSignal.timeout(4_500)});
  return response.ok?await response.json() as LiveFeed:null;
}
export function presentEsp1(sample:LiveSample,site:string,fallback:Realtime={}):Realtime{
  if(site!=='puerto-montt')return sample.realtime;
  const fields=['batterySocCalculated','batteryDisplaySoc','batteryDisplaySocMethod',
    'batteryDisplayEnergyAvailableWh','batteryDisplayEnergyRemainingWh','batteryDisplayEnergyIncomplete',
    'batteryDisplayGapEstimatedWh','batteryDisplayGapProvisional','batteryFloatBaseAt','batterySocWarning','batterySocColor',
    'batterySocLastUpdate','batteryDataStale'];
  const soc=Object.fromEntries(fields.filter(key=>Object.hasOwn(fallback,key)).map(key=>[key,fallback[key]]));
  const last=Date.parse(String(soc.batterySocLastUpdate||fallback.currentTime||''));
  if(soc.batteryDisplaySocMethod==='wh'&&typeof soc.batteryDisplaySoc==='number')
    return {...sample.realtime,...soc,batteryDataStale:soc.batteryDataStale===true||!Number.isFinite(last)||Date.now()-last>6*60_000};
  return {...sample.realtime,batterySocCalculated:null};
}
export function useEsp1Live(enabled:boolean){
  const [feed,setFeed]=useState<LiveFeed|null>(null);
  const pending=useRef<Promise<void>|null>(null);
  const refresh=useCallback(()=>{
    if(!enabled||pending.current)return pending.current;
    const request=(async()=>{
      try{
        const value=await loadFeed();
        if(value?.source==='esp1'&&value.sites)setFeed(value);
      }catch{/* A transient failure does not erase a fresh sample. */}
      finally{pending.current=null;}
    })();
    pending.current=request;return request;
  },[enabled]);
  useEffect(()=>{
    if(!enabled)return;
    const tick=()=>{if(document.visibilityState==='visible')void refresh()};
    tick();
    const timer=window.setInterval(tick,cadenceMs);
    document.addEventListener('visibilitychange',tick);
    return()=>{window.clearInterval(timer);document.removeEventListener('visibilitychange',tick)};
  },[enabled,refresh]);
  return {refresh,site:(key:string)=>{
    const sample=enabled?feed?.sites[key]:null;
    if(!sample)return null;
    return isTelemetryFresh('esp1',sample.sampledAt)?sample:null;
  }};
}
