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
const socFields=['batterySoc','batterySocCalculated','batteryDisplaySoc','batteryDisplaySocMethod','batterySocScale','batterySocVersion',
  'batteryDisplayEnergyAvailableWh','batteryDisplayEnergyRemainingWh','batteryDisplayEnergyIncomplete',
  'batteryDisplayGapEstimatedWh','batteryDisplayGapProvisional','batteryFloatBaseAt','batterySocWarning','batterySocColor',
  'batterySocLastUpdate','batteryDataStale','batterySocSource','batterySocConfidence','batterySocPendingCalibration',
  'batteryAvailableWh','batteryUsableCapacityWh','batteryTodayChargeWh','batteryTodayDischargeWh','batteryEnergyStatus','batterySocRecalculating'];
export function socOnly(source:Realtime={}):Realtime{
  if(source.batterySocScale!=='usable'||typeof source.batteryDisplaySoc!=='number')return {};
  const data=Object.fromEntries(socFields.filter(k=>Object.hasOwn(source,k)).map(k=>[k,source[k]]));
  return {...data,batteryCapacity:source.batteryDisplaySoc};
}
export function newestSoc(...sources:Realtime[]):Realtime {
  const selected=sources.map(socOnly).filter(s=>typeof s.batteryDisplaySoc==='number')
    .sort((a,b)=>(Date.parse(String(b.batterySocLastUpdate))||0)-(Date.parse(String(a.batterySocLastUpdate))||0))[0];
  return selected?{...selected,batteryDataStale:selected.batteryDataStale===true||Date.now()-(Date.parse(String(selected.batterySocLastUpdate))||0)>120000}:{};
}
export function presentEsp1(sample:LiveSample,site:string,fallback:Realtime={}):Realtime{
  if(site!=='puerto-montt')return sample.realtime;
  const soc=newestSoc(sample.realtime,fallback);
  const last=Date.parse(String(soc.batterySocLastUpdate||''));
  if(typeof soc.batteryDisplaySoc==='number')
    return {...sample.realtime,...soc,batteryDataStale:soc.batteryDataStale===true||!Number.isFinite(last)||Date.now()-last>2*60_000};
  return {...sample.realtime,batterySocCalculated:null};
}
// SOC has a separate clock from the inverter and remains visible with an
// explicit estimate when both live channels are unavailable.
export function usePuertoMonttSoc(enabled:boolean):Realtime{
  const [soc,setSoc]=useState<Realtime>({});
  useEffect(()=>{
    if(!enabled){setSoc({});return;}
    let stopped=false,busy=false;
    const tick=async()=>{
      if(stopped||busy||document.visibilityState!=='visible')return;
      busy=true;
      try{
        const r=await fetch('/api/public/pm-soc',{credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(5000)});
        if(r.ok&&!stopped){const value=await r.json() as Realtime; if(value.batterySocScale==='usable')setSoc(value);}
      }catch{/* Preserve the last known value, not a fictitious zero. */}
      finally{busy=false;}
    };
    void tick();
    const timer=window.setInterval(()=>void tick(),60000);
    const resume=()=>void tick();
    document.addEventListener('visibilitychange',resume);
    window.addEventListener('online',resume);
    return()=>{stopped=true;window.clearInterval(timer);document.removeEventListener('visibilitychange',resume);window.removeEventListener('online',resume);};
  },[enabled]);
  return soc;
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
