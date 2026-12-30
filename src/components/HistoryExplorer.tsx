import { useMemo, useState } from 'react';
import { CalendarSearch, Database } from 'lucide-react';
import EChart from './EChart';
import PvAccumulatedBar from './PvAccumulatedBar';
import { api } from '../services/api';
import { fetchProviderSeries, type EnergyProvider } from '../services/providerHistory';
import type { HistoryRow } from '../types';
import { chileSiteRangeApiRange,dailyEnergy,effectiveGridPower,formatSiteDate,loadPower,parseApiTime,pvPower,siteRangeUtc,siteWeekDateRange,kwh,solarSystemToLoadPower } from '../utils/energy';

type Mode='day'|'week'|'month'|'year'|'range';
const addDays=(date:string,days:number)=>{const [y,m,d]=date.split('-').map(Number);return new Date(Date.UTC(y,m-1,d+days)).toISOString().slice(0,10)};
function rangeFor(mode:Mode,date:string,customEnd:string){
  if(mode==='day')return {start:date,end:addDays(date,1)};
  if(mode==='week')return siteWeekDateRange(date);
  if(mode==='month'){const [y,m]=date.split('-').map(Number);return {start:`${date.slice(0,7)}-01`,end:new Date(Date.UTC(y,m,1)).toISOString().slice(0,10)}}
  if(mode==='year'){const year=date.slice(0,4);return {start:`${year}-01-01`,end:`${Number(year)+1}-01-01`}}
  return {start:date,end:addDays(customEnd||date,1)};
}

export default function HistoryExplorer({deviceSn,siteLabel,provider,gridLabel='Red activa'}:{deviceSn:string;siteLabel:string;provider:EnergyProvider;gridLabel?:string}){
  const [mode,setMode]=useState<Mode>('day'),[date,setDate]=useState(formatSiteDate()),[endDate,setEndDate]=useState(formatSiteDate());
  const [rows,setRows]=useState<HistoryRow[]>([]),[source,setSource]=useState(''),[message,setMessage]=useState('Elige un período para consultar y respaldar sus datos.'),[loading,setLoading]=useState(false);
  const [backupMessage,setBackupMessage]=useState('');
  const [backupBusy,setBackupBusy]=useState(false);
  async function downloadBackup(){
    setBackupBusy(true);setBackupMessage('');
    try{
      const utc=siteRangeUtc(date,addDays(date,1));
      const lines:string[]=[];
      let offset:number|null=0;
      while(offset!==null){
        const query=new URLSearchParams({start:utc.start,end:utc.end,offset:String(offset)});
        const result:{rows:unknown[];nextOffset:number|null}=await api(`devices/${encodeURIComponent(deviceSn)}/esp1-backup?${query}`);
        lines.push(...result.rows.map(row=>JSON.stringify(row)+'\n'));
        if(result.nextOffset!==null&&result.nextOffset<=offset)throw new Error('Respuesta de respaldo incompleta.');
        offset=result.nextOffset;
      }
      if(!lines.length){setBackupMessage('No hay muestras recuperadas de ESP32‑1 para este día.');return;}
      const href=URL.createObjectURL(new Blob(lines,{type:'application/x-ndjson'}));
      const link=document.createElement('a');link.href=href;link.download=`esp1-${date}.ndjson`;
      link.click();window.setTimeout(()=>URL.revokeObjectURL(href),30_000);
      setBackupMessage(`${lines.length} muestras originales de ESP32‑1 recuperadas.`);
    }catch{setBackupMessage('No se pudo recuperar el respaldo de ESP32‑1.');}
    finally{setBackupBusy(false);}
  }
  const energy=useMemo(()=>dailyEnergy(rows),[rows]);
  const parsed=useMemo(()=>rows.map(row=>({row,time:parseApiTime(row.currentTime??row.createTime??row.collectTime??row.dataTime??row.time)})).filter((item):item is {row:HistoryRow;time:Date}=>Boolean(item.time)),[rows]);
  const option=useMemo(()=>({tooltip:{trigger:'axis',confine:true},legend:{textStyle:{color:'#a9bdc3'}},grid:{left:48,right:18,top:54,bottom:42,containLabel:true},xAxis:{type:'category',data:parsed.map(item=>item.time.toLocaleString('es-CL',{timeZone:'America/Santiago',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})),axisLabel:{color:'#789099',hideOverlap:true}},yAxis:{type:'value',name:'W',axisLabel:{color:'#789099'},splitLine:{lineStyle:{color:'rgba(110,150,160,.12)'}}},series:[{name:'Producción fotovoltaica (PV1 + PV2)',type:'line',showSymbol:false,data:parsed.map(item=>pvPower(item.row,1)+pvPower(item.row,2)),lineStyle:{color:'#efbd34'},itemStyle:{color:'#efbd34'}},{name:'Aporte solar + batería a la casa',type:'line',showSymbol:false,data:parsed.map(item=>solarSystemToLoadPower(item.row)),lineStyle:{color:'#49d984'},itemStyle:{color:'#49d984'}},{name:'Consumo de la casa',type:'line',showSymbol:false,data:parsed.map(item=>loadPower(item.row)),lineStyle:{color:'#a96fff'},itemStyle:{color:'#a96fff'}},{name:gridLabel,type:'line',showSymbol:false,data:parsed.map(item=>effectiveGridPower(item.row)),lineStyle:{color:'#4f9fff'},itemStyle:{color:'#4f9fff'}}]}),[parsed,gridLabel]);
  async function search(){
    if(!deviceSn)return;const range=rangeFor(mode,date,endDate);if(range.end<=range.start){setMessage('La fecha final debe ser igual o posterior a la inicial.');return}
    setLoading(true);setMessage(`Consultando el respaldo ${provider==='watchpower'?'WatchPower':'i.Solar'} de Mi Solar…`);
    try{const utc=siteRangeUtc(range.start,range.end);const resolution=mode==='year'?'day':'hour';const stored=await fetchProviderSeries({deviceSn,provider,start:utc.start,end:utc.end,resolution});if(stored.list?.length){setRows(stored.list);setSource(`Archivo ${provider==='watchpower'?'WatchPower':'i.Solar'}`);setMessage(`${stored.list.length} períodos consolidados recuperados.`);return}if(provider==='watchpower'){setRows([]);setSource('Archivo WatchPower');setMessage('WatchPower aún no tiene muestras para este período.');return}const apiRange=chileSiteRangeApiRange(range.start,range.end);const fresh=await api<{list:HistoryRow[]}>(`devices/${deviceSn}/history?start=${encodeURIComponent(apiRange.start)}&end=${encodeURIComponent(apiRange.end)}&maxPages=50`);setRows(fresh.list||[]);setSource('i.Solar · nuevos datos respaldados');setMessage(`${fresh.list?.length||0} muestras nuevas encontradas.`)}
    catch(error){setRows([]);setSource('');setMessage(error instanceof Error?error.message:'No fue posible consultar el período.')}finally{setLoading(false)}
  }
  const dateType=mode==='month'?'month':mode==='year'?'number':'date';
  const periodTitle=mode==='day'?new Date(`${date}T12:00`).toLocaleDateString('es-CL',{dateStyle:'long'}):mode==='week'?`Semana de ${new Date(`${rangeFor(mode,date,endDate).start}T12:00`).toLocaleDateString('es-CL',{day:'numeric',month:'long'})}`:mode==='month'?new Date(`${date}T12:00`).toLocaleDateString('es-CL',{month:'long',year:'numeric'}):mode==='year'?date.slice(0,4):`${date} al ${endDate}`;
  return <section className="panel history-explorer"><header><div><small>Histórico permanente · {siteLabel}</small><h2><CalendarSearch size={22}/> Día · semana · mes · año</h2></div>{source&&<span><Database size={14}/>{source}</span>}</header><div className="history-search-form"><label>Período<select value={mode} onChange={event=>setMode(event.target.value as Mode)}><option value="day">Día</option><option value="week">Semana</option><option value="month">Mes</option><option value="year">Año</option><option value="range">Rango personalizado</option></select></label><label>{mode==='month'?'Mes':mode==='year'?'Año':'Fecha'}<input type={dateType} min={mode==='year'?'2020':undefined} max={mode==='year'?'2100':undefined} value={mode==='month'?date.slice(0,7):mode==='year'?date.slice(0,4):date} onChange={event=>setDate(mode==='month'?`${event.target.value}-01`:mode==='year'?`${event.target.value}-01-01`:event.target.value)}/></label>{mode==='range'&&<label>Hasta<input type="date" value={endDate} min={date} onChange={event=>setEndDate(event.target.value)}/></label>}<button type="button" onClick={search} disabled={loading}>{loading?'Buscando…':'Consultar período'}</button>{mode==='day'&&<button type="button" onClick={()=>void downloadBackup()} disabled={backupBusy||!deviceSn||!date}>{backupBusy?'Recuperando…':'Descargar respaldo ESP32‑1'}</button>}</div>{backupMessage&&<p role="status">{backupMessage}</p>}<p className="history-search-message">{message}</p>{rows.length>1&&<><div className="history-result-kpis"><span><small>Períodos</small><strong>{rows.length.toLocaleString('es-CL')}</strong></span><span><small>Producción fotovoltaica</small><strong>{kwh(energy.solar)}</strong></span><span><small>Consumo</small><strong>{kwh(energy.load)}</strong></span><span><small>{gridLabel}</small><strong>{kwh(energy.gridImport)}</strong></span></div><div className="energy-series-explanation"><p><b>Producción fotovoltaica:</b> toda la energía generada por PV1 + PV2, ya sea que vaya a la casa o a cargar batería.</p><p><b>Aporte solar + batería a la casa:</b> parte del consumo cubierta directamente por paneles más la descarga efectiva de batería; no incluye red.</p></div><EChart option={option}/><PvAccumulatedBar energy={energy} title={`PV1 y PV2 · ${periodTitle}`}/></>}</section>;
}
