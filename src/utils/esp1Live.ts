import { useCallback,useEffect,useRef,useState } from 'react';
import type { Realtime } from '../types';

type LiveSample={sampledAt:string;realtime:Realtime};
type LiveFeed={source:'esp1';sites:Partial<Record<string,LiveSample|null>>};
const cadenceMs=5_000, freshnessMs=25_000;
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
        const res=await fetch('/api/public/esp1-live',{credentials:'omit',signal:AbortSignal.timeout(4_500)});
        const value= res.ok?await res.json() as LiveFeed:null;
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
    const age=Date.now()-Date.parse(sample.sampledAt);
    return age>=-2500&&age<=freshnessMs?sample:null;
  }};
}
