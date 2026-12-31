import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, RefreshCw, Sun } from 'lucide-react';
import MonitorView from './MonitorView';
import type { Device, HistoryRow, Realtime } from '../types';
import { dailyEnergy, formatClock, formatDate, inverterOutputPriority } from '../utils/energy';
import { ARRAYAN_BATTERY_BANK, ARRAYAN_INVERTER } from '../utils/equipmentElectrical';
import { siteProfile } from '../utils/site';
import { newestSoc, presentEsp1, useEsp1Live, usePuertoMonttSoc } from '../utils/esp1Live';
import { isTelemetryFresh } from '../utils/telemetryFreshness';

type PublicMonitorSite={
  id:number;
  key:string;
  name:string;
  available:boolean;
  provider?:'isolar'|'watchpower';
  sampledAt?:string|null;
  realtime:Realtime;
  history:HistoryRow[];
  forecastTodayKwh:number|null;
};
type PublicMonitorPayload={
  readOnly:true;
  generatedAt:string;
  date:string;
  refreshAfterSeconds:number;
  sites:PublicMonitorSite[];
};
type MonitorSource='auto'|'esp1'|'misolar';
type SavedLiveSite=Pick<PublicMonitorSite,'key'|'sampledAt'|'realtime'|'available'>;
const ISOLAR_CHECK_INTERVAL_MS=120_000;
const HISTORY_REFRESH_INTERVAL_MS=300_000;

function savedIsFresh(site:PublicMonitorSite){
  return site.available&&isTelemetryFresh('isolar',site.sampledAt||site.realtime.currentTime);
}

export default function PublicMonitorApp(){
  const [source,setSource]=useState<MonitorSource>(()=>{
    try{const saved=localStorage.getItem('miSolarPublicMonitorSource');return saved==='esp1'||saved==='misolar'?saved:'auto'}catch{return 'auto'}
  });
  const espLive=useEsp1Live(source!=='misolar');
  const [payload,setPayload]=useState<PublicMonitorPayload|null>(null);
  const [savedLive,setSavedLive]=useState<SavedLiveSite[]>([]);
  const [selected,setSelected]=useState(()=>{try{return localStorage.getItem('miSolarPublicMonitorSite')||''}catch{return ''}});
  const [clock,setClock]=useState(()=>formatClock());
  const [refreshing,setRefreshing]=useState(true);
  const [error,setError]=useState('');
  const requestRef=useRef<Promise<void>|null>(null);
  const liveRequestRef=useRef<Promise<void>|null>(null);

  const loadSavedLive=useCallback(()=>{
    if(liveRequestRef.current)return liveRequestRef.current;
    const request=(async()=>{
      try{
        const response=await fetch('/api/public/monitor/live',{headers:{Accept:'application/json'},credentials:'omit',signal:AbortSignal.timeout(4_500)});
        if(!response.ok)return;
        const next=await response.json();
        if(next?.readOnly&&Array.isArray(next.sites))setSavedLive(previous=>{
          const merged=new Map(previous.map(site=>[site.key,site]));
          for(const site of next.sites as SavedLiveSite[]){
            const timestamp=Date.parse(String(site.sampledAt||''));
            if(Number.isFinite(timestamp)&&timestamp>=(Date.parse(String(merged.get(site.key)?.sampledAt||''))||0))merged.set(site.key,site);
          }
          return Array.from(merged.values());
        });
      }catch{/* Keep the last valid reading and its original timestamp. */}
      finally{liveRequestRef.current=null}
    })();
    liveRequestRef.current=request;
    return request;
  },[]);

  const load=useCallback(async()=>{
    if(requestRef.current)return requestRef.current;
    const request=(async()=>{
      setRefreshing(true);
      try{
        const response=await fetch('/api/public/monitor',{headers:{Accept:'application/json'},credentials:'omit'});
        if(!response.ok)throw new Error(`HTTP ${response.status}`);
        const next=await response.json() as PublicMonitorPayload;
        if(!next?.readOnly||!Array.isArray(next.sites))throw new Error('Respuesta pública inválida.');
        setPayload(next);
        setError('');
        setSelected(current=>{
          const valid=next.sites.some(site=>site.key===current);
          const fallback=next.sites.find(site=>site.available)?.key||next.sites[0]?.key||'';
          return valid?current:fallback;
        });
      }catch{
        setError('No fue posible leer el estado respaldado de Mi Solar.');
      }finally{
        setRefreshing(false);
        requestRef.current=null;
      }
    })();
    requestRef.current=request;
    return request;
  },[]);

  useEffect(()=>{
    document.title='Estado monitor · Mi Solar';
    void load();
    const clockTimer=window.setInterval(()=>setClock(formatClock()),1_000);
    const resume=()=>{if(document.visibilityState==='visible')void load()};
    const refreshTimer=window.setInterval(resume,HISTORY_REFRESH_INTERVAL_MS);
    document.addEventListener('visibilitychange',resume);
    window.addEventListener('online',resume);
    return()=>{
      window.clearInterval(clockTimer);
      window.clearInterval(refreshTimer);
      document.removeEventListener('visibilitychange',resume);
      window.removeEventListener('online',resume);
    };
  },[load]);

  useEffect(()=>{if(selected)try{localStorage.setItem('miSolarPublicMonitorSite',selected)}catch{/* El monitor también funciona en navegación privada. */}},[selected]);

  const site=payload?.sites.find(item=>item.key===selected)||payload?.sites.find(item=>item.available)||payload?.sites[0];
  const profile=siteProfile(site?.name||'');
  const independentSoc=usePuertoMonttSoc(profile.key==='puerto-montt');
  // The public catalog uses site:2/site:3; the ESP feed uses installation slugs.
  const espSample=site?espLive.site(profile.key):null;
  const preferSaved=source==='misolar'||(source==='auto'&&!espSample);
  useEffect(()=>{
    try{localStorage.setItem('miSolarPublicMonitorSource',source)}catch{/* Private browsing. */}
  },[source]);
  useEffect(()=>{
    if(!preferSaved)return;
    const tick=()=>{if(document.visibilityState==='visible')void loadSavedLive()};
    tick();
    const timer=window.setInterval(tick,ISOLAR_CHECK_INTERVAL_MS);
    document.addEventListener('visibilitychange',tick);
    window.addEventListener('online',tick);
    return()=>{window.clearInterval(timer);document.removeEventListener('visibilitychange',tick);window.removeEventListener('online',tick)};
  },[preferSaved,loadSavedLive]);
  const freshSaved=site?savedLive.find(item=>item.key===site.key&&Date.parse(String(item.sampledAt||''))>=(Date.parse(String(site.sampledAt||''))||0)):undefined;
  const saved=site&&freshSaved?{...site,...freshSaved}:site;
  const devices:Device[]=payload?.sites.map(item=>({deviceSn:item.key,nickName:item.name,onlineStatus:espLive.site(siteProfile(item.name).key)||savedIsFresh(item)?1:0}))||[];
  const today=useMemo(()=>({...dailyEnergy(site?.history||[]),date:payload?.date||''}),[site?.history,payload?.date]);

  if(!payload||!site||!saved){
    return <main className="public-monitor-state">
      <div><span><Sun/></span><small>Mi Solar · acceso público</small><h1>Estado monitor</h1>
        {error||payload?<><AlertTriangle/><p>{error || 'Todavía no hay una lectura completa respaldada.'}</p><button type="button" onClick={()=>void load()}><RefreshCw/> Reintentar</button></>:<><RefreshCw className="spin"/><p>Preparando la última información respaldada…</p></>}
      </div>
    </main>;
  }

  const showEsp=!preferSaved;
  const missing=showEsp?!espSample:!savedIsFresh(saved);
  const soc=profile.key==='puerto-montt'?newestSoc(espSample?.realtime||{},independentSoc,saved.realtime):{};
  const data=missing?{...soc,batteryDataStale:true}:{...(showEsp&&espSample?presentEsp1(espSample,profile.key,saved.realtime):saved.realtime),...soc};
  const liveStatus=missing?'Sin datos':'En línea';
  const priority=inverterOutputPriority(data);
  return <MonitorView
    devices={devices}
    selected={site.key}
    onSelect={setSelected}
    clock={clock}
    lastDataLabel={missing?'—':formatDate(showEsp?espSample?.sampledAt:saved.sampledAt||saved.realtime.currentTime)}
    liveStatus={liveStatus}
    refreshing={refreshing}
    onRefresh={()=>{if(source!=='misolar')void espLive.refresh();if(preferSaved)void loadSavedLive();void load()}}
    onClose={()=>{window.location.href='/'}}
    data={data}
    sourceControl={<label className="monitor-compact-site monitor-source"><span>Fuente</span><select value={source} onChange={event=>setSource(event.target.value as MonitorSource)}><option value="auto">Auto · {showEsp?'ESP32‑1':'Mi Solar'}</option><option value="esp1">ESP32‑1</option><option value="misolar">Mi Solar</option></select></label>}
    unavailableMessage={missing?(showEsp?'Sin datos recientes del ESP32‑1 para esta instalación.':'Sin datos recientes de i.Solar para esta instalación.'):undefined}
    history={site.history}
    today={today}
    gridLabel={profile.gridConnected?'Red activa':'Generador'}
    pvCount={profile.key==='arrayan'?2:1}
    outputPriority={priority==='—'?null:priority}
    batteryBank={profile.key==='arrayan'?ARRAYAN_BATTERY_BANK:null}
    inverterProfile={profile.key==='arrayan'?ARRAYAN_INVERTER:null}
    forecastTodayKwh={site.forecastTodayKwh}
  />;
}
