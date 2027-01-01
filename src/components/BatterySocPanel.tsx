import { Suspense, useEffect, useMemo, useState } from 'react';
import { api } from '../services/api';
import EChart from './EChart';
import { usableBatteryEnergyLabel } from '../utils/batteryEnergy';

type Settings = { [key: string]: number | boolean | [number, number][]; curve: [number, number][]; floatV: number; absorptionV: number; reserve: number; compensatedCorrection: boolean };
type Point = Record<string, unknown>;
type Payload = {
  settings: Settings;
  telemetry: Point;
  points: Point[];
  energyCycles?: { startedAt: number; endedAt: number; capacityWh: number; remainingWh: number; enteredWh: number; deliveredWh: number; missingMinutes: number; ahSocBeforeSync: number | null }[];
  events: { at: string; kind: string; method?: string; soc?: number; settings?: Settings }[];
  statistics: Record<'daily' | 'monthly' | 'yearly', { date: string; average: number; samples: number }[]>;
};
const labels: Record<string, string> = {
  batteries: 'Número de baterías', series: 'Baterías en serie', parallel: 'Ramas en paralelo',
  individualAh: 'Capacidad individual (Ah)', nominalAh: 'Capacidad nominal (Ah)', effectiveAh: 'Capacidad efectiva (Ah)',
  nominalV: 'Voltaje nominal (V)', nominalWh: 'Energía nominal (Wh)', floatV: 'Flotación (V)',
  absorptionV: 'Absorción de referencia (V)', floatToleranceV: 'Tolerancia de flotación (± V)',
  resistanceOhm: 'Resistencia equivalente experimental (Ω)', restA: 'Corriente máxima de reposo (A)',
  restMinutes: 'Reposo mínimo (min)', averageMinutes: 'Promedio de voltaje (min)', efficiency: 'Eficiencia en Ah (0,99 = 99 %)',
  energyChargeEfficiency: 'Recuperación de recarga en Wh (0,95 = 95 %)',
  low: 'Alerta baja (%)', reserve: 'Reserva (%)', critical: 'Alerta crítica (%)', maxGapMinutes: 'Intervalo máximo integrable (min)',
  gapFallbackW: 'Potencia de referencia sin historial (W, antes del +30 %)'
};
const methods: Record<string, string> = {
  'awaiting-float': 'Esperando flotación para fijar la base al 100 %',
  'voltage-initial': 'Estimación inicial por voltaje', 'voltage-only': 'Estimación progresiva por voltaje sin corriente',
  'rest-voltage': 'Corrección por voltaje en reposo', 'coulomb': 'Integración de corriente DC', 'held': 'Último valor conservado',
  'energy-usable':'Integración de energía útil ESP1 / iSolar', 'full': 'Carga completa confirmada', 'manual': 'Calibración manual', 'unavailable': 'Sin datos suficientes'
};
const when = (x: unknown) => typeof x === 'string' ? new Date(x).toLocaleString('es-CL', { timeZone: 'America/Santiago' }) : '—';
const val = (x: unknown, unit = '', divisor = 1) => typeof x === 'number'
  ? `${(x/divisor).toLocaleString('es-CL', { maximumFractionDigits: unit==='%'||unit==='pp'?0:2 })}${unit ? ' '+unit : ''}` : '—';
const autonomy = (x: unknown) => x == null ? 'No aplicable' : val(x,'min');
const phases: Record<string,string> = {
  synchronized: 'SOC sincronizado al 100 %', 'float-confirmed': 'Flotación confirmada', 'float-pending': 'Flotación pendiente de confirmación',
  'near-full': 'Carga próxima a completarse', charging: 'Cargando', discharging: 'Descargando', rest: 'Reposo', insufficient: 'Datos insuficientes'
};
const conditions: Record<string,string> = {
  telemetry: 'voltaje y corriente medidos y recientes', voltage: 'voltaje de flotación', current: 'corriente medida de 0 A', 'prior-charge': 'carga previa',
  'charger-evidence': 'evidencia del cargador o energía disponible', 'new-cycle': 'un nuevo ciclo de descarga y carga',
  'recharge-evidence': 'recarga registrada desde la última descarga'
};
function options(points: Point[], series: [string, string][], unit: string, divisor = 1) {
  return {
    tooltip: { trigger: 'axis', confine: true }, legend: { type: 'scroll', textStyle: { color: '#c5d6df' } },
    grid: { top: 40, left: 55, right: 20, bottom: 57 },
    xAxis: { type: 'time', axisLabel: { color: '#b3c7d0' } },
    yAxis: { type: 'value', name: unit, ...(unit==='%'?{minInterval:1}:{}), axisLabel: { color: '#b3c7d0' } },
    dataZoom: [{ type: 'inside', zoomOnMouseWheel: 'ctrl' }, { type: 'slider', height: 15, bottom: 6 }],
    series: series.map(([name, field]) => ({ type: field === 'sync' ? 'scatter' : 'line', name,
      showSymbol: field === 'sync', symbolSize: 10,
      data: points.map((p) => [p.at, typeof p[field] === 'number' ? (unit==='%'?Math.round(p[field]/divisor):p[field]/divisor) : null]) }))
  };
}

export default function BatterySocPanel({ deviceSn, canManage }: { deviceSn: string; canManage: boolean }) {
  const [data, setData] = useState<Payload | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [chartsOpen, setChartsOpen] = useState(false);
  const path = `devices/${encodeURIComponent(deviceSn)}/battery-soc`;
  async function load() {
    const next = await api<Payload>(`${path}/history`);
    setData(next);
    setDraft(next.settings);
  }
  useEffect(() => { void load().catch((e: Error) => setStatus(e.message));
    const timer=window.setInterval(()=>{if(document.visibilityState==='visible')void api<Payload>(`${path}/history`).then(setData).catch(()=>{});},60000);
    return()=>window.clearInterval(timer); }, [path]);
  async function save(action: 'settings' | 'restore') {
    if (busy) return;
    setBusy(true);
    setStatus('');
    try {
      await api(`${path}/settings`, { method: 'PATCH', body: JSON.stringify({ action, settings: draft }) });
      await load();
      setStatus('Cambios guardados.');
    } catch (error) { setStatus(error instanceof Error ? error.message : 'No se pudo guardar.'); }
    finally { setBusy(false); }
  }
  const d = data?.telemetry;
  const synchronization = d?.batterySocLastSynchronization as Point | null | undefined;
  const charts = useMemo(() => data && chartsOpen ? [
    options(data.points.map((p) => ({ ...p, sync: p.batteryCalibrationEvent === 'full' ? 100 : null,
      float: ['synchronized','float-confirmed'].includes(String(p.batteryFloatState)) ? 100 : null })),
      [['SOC por energía · Wh','batteryEnergySoc'],['Referencia física por Ah','batterySocAh'],['Voltronic (diagnóstico)','batterySocInverter'],['Voltaje directo','batterySocVoltage'],
        ['Voltaje compensado','batterySocCompensated'],['Sincronización','sync'],['Flotación confirmada','float']], '%'),
    options(data.points, [['Voltaje','batteryVoltage'],['Promedio','batteryVoltageAverage'],['Compensado','batteryVoltageCompensated']], 'V'),
    options(data.points, [['Corriente DC','batteryCurrent']], 'A'),
    options(data.points, [['Potencia DC','batteryPower']], 'W'),
    options(data.points, [['Energía ingresada hoy','batteryTodayChargeWh'],['Energía extraída hoy','batteryTodayDischargeWh']], 'kWh', 1000),
    { tooltip: { trigger: 'item' }, xAxis: { type: 'value', name: 'V', scale: true }, yAxis: { type: 'value', name: '%', max: 100 },
      series: [{ type: 'line', name: 'Curva en reposo', data: data.settings.curve.map(([soc,v]) => [v,soc]) },
        { type: 'scatter', name: 'Posición aproximada', data: data.telemetry.batteryVoltageAverage == null ? []
          : [[data.telemetry.batteryVoltageAverage,data.telemetry.batterySocVoltage]], symbolSize: 12 }] }
  ] : [], [data, chartsOpen]);
  const stats: [string, string][] = d ? [
    ['SOC de Inicio y Monitor', val(d.batteryDisplaySoc,'%')], ['Voltaje directo', val(d.batterySocVoltage,'%')],
    ['SOC original (diagnóstico)', val(d.batterySocInverter,'%')], ['Diferencia Mi Solar − Voltronic', val(d.batterySocDifference,'pp')],
    ['SOC por voltaje compensado', val(d.batterySocCompensated,'%')],
    ['Estado', ({ charging: 'Cargando', discharging: 'Descargando', rest: 'Reposo', unknown: 'Desconocido' })[String(d.batteryState)] || '—'],
    ['Confianza', ({ high: 'Alta', medium: 'Media', estimated:'Estimada', low: 'Baja', insufficient: 'Datos insuficientes' })[String(d.batterySocConfidence)] || '—'],
    ['Método', methods[String(d.batterySocMethod)] || '—'], ['Voltaje', val(d.batteryVoltage,'V')],
    ['Voltaje promedio', val(d.batteryVoltageAverage,'V')],
    ['Corriente de entrada', val(typeof d.batteryCurrent === 'number' ? Math.max(0,-d.batteryCurrent) : null,'A')],
    ['Corriente de salida', val(typeof d.batteryCurrent === 'number' ? Math.max(0,d.batteryCurrent) : null,'A')],
    ['Origen de la corriente', d.batteryCurrentSource === 'measured' ? 'Lectura del inversor' : d.batteryCurrentSource === 'power-nominal' ? 'Estimada con potencia DC y voltaje nominal' : '—'],
    ['Voltaje compensado / ajuste', `${val(d.batteryVoltageCompensated,'V')} / ${val(d.batteryVoltageCompensation,'V')}`],
    ['Resistencia configurada / aprendida', `${val(d.batteryResistanceOhm,'mΩ',.001)} / ${val(d.batteryResistanceEstimatedOhm,'mΩ',.001)}`],
    ['Muestras de resistencia', val(d.batteryResistanceSamples)],
    ['Confianza de resistencia', ({high:'Alta',medium:'Media',low:'Baja',insufficient:'Datos insuficientes'})[String(d.batteryResistanceConfidence)] || '—'],
    ['Potencia (+ entrega / − carga)', val(d.batteryPower,'W')], ['Voltajes de referencia flotación / absorción', `${val(data.settings.floatV,'V')} / ${val(data.settings.absorptionV,'V')}`],
    ['Capacidad nominal', val(d.batteryCapacityWh,'kWh',1000)], ['Capacidad nominal / efectiva', `${val(d.batteryCapacityAh,'Ah')} / ${val(d.batteryEffectiveCapacityAh,'Ah')}`],
    ['Energía / carga restante', `${val(d.batteryRemainingWh,'kWh',1000)} / ${val(d.batteryRemainingAh,'Ah')}`],
    [usableBatteryEnergyLabel, val(d.batteryAvailableWh,'kWh',1000)],
    ['Energía del día, entrada / salida', `${val(d.batteryTodayChargeWh,'kWh',1000)} / ${val(d.batteryTodayDischargeWh,'kWh',1000)}`],
    ['Autonomía hasta reserva, instantánea / 15 min / 60 min', [d.batteryAutonomyMinutes,d.batteryAutonomy15Minutes,d.batteryAutonomy60Minutes].map(autonomy).join(' / ')],
    ['Última calibración', when(d.batterySocLastCalibration)], ['Tiempo desde calibración', val(d.batterySocCalibrationAgeMinutes,'min')],
    ['Última corrección en reposo', when(d.batterySocRestCorrection)],
    ['Última flotación base', when(d.batteryFloatBaseAt)],
    ['Tiempo desde sincronización', val(d.batterySocSynchronizationAgeMinutes,'min')],
    ['Voltaje / corriente al sincronizar', `${val(synchronization?.voltage,'V')} / ${val(synchronization?.current,'A')}`],
    ['Sincronizaciones automáticas', val(d.batterySocSynchronizationCount)],
    ['Detección de flotación', phases[String(d.batteryFloatState)] || '—'],
    ['Tiempo de flotación', val(d.batteryFloatMinutes,'min')],
    ['Energía desde sincronización, entrada / salida', `${val(d.batteryCycleChargeWh,'kWh',1000)} / ${val(d.batteryCycleDischargeWh,'kWh',1000)}`],
    ['Carga / descarga registradas', `${val(d.batteryChargeAh,'Ah')} / ${val(d.batteryDischargeAh,'Ah')}`],
    ['Tiempo en reposo', val(d.batteryRestMinutes,'min')], ['Fuente', String(d.batterySocSource || '—')],
    ['Último dato', when(d.batterySocLastUpdate)], ['Calidad', d.batteryDataStale ? 'Desactualizado' : d.batterySocPendingCalibration ? 'Pendiente de calibración' : 'Estimación calibrada']
  ] : [];
  return <section className="panel soc-panel">
    <h2>Batería · Puerto Montt</h2>
    {status && <p role="status">{status}</p>}
    {!d && !status && <p>Cargando SOC…</p>}
    {d && <section aria-label="Comparación de batería por energía">
      <h3>Saldo por energía desde la última flotación</h3>
      <p>El SOC útil (0–100 %) excluye la reserva de 2.304 Wh. Parte de {val(d.batteryEnergyReferenceWh,'kWh',1000)} y acredita el {val(typeof d.batteryEnergyChargeEfficiency === 'number' ? d.batteryEnergyChargeEfficiency * 100 : null,'%')} de cada recarga. Son referencias nominales, no mediciones de capacidad o eficiencia.</p>
      {d.batterySocFullConfirmed === false && d.batteryDisplaySoc === 99 && <p>Carga completa por confirmar. Alcanzar el tope estimado en Wh no confirma el 100 %.</p>}
      {d.batteryEnergyStatus === 'awaiting-float' && <p>Esperando flotación válida para iniciar el saldo por energía. Si hay un saldo por Ah, se muestra como referencia mientras tanto.</p>}
      {d.batteryEnergyGapProvisional === true && <p>Sin potencia reciente: se descuenta una estimación provisional con un margen del 30 % y no se acredita recarga.</p>}
      {d.batteryEnergyStatus === 'stale' && d.batteryEnergyGapProvisional !== true && <p>Lectura atrasada: se conserva el último saldo disponible.</p>}
      {typeof d.batteryEnergyGapUnfilledMinutes === 'number' && d.batteryEnergyGapUnfilledMinutes > 0 &&
        <p>El ciclo conserva {val(d.batteryEnergyGapUnfilledMinutes,'min')} de huecos anteriores sin reconstruir.</p>}
      <dl>
        <div><dt>SOC por energía · Wh</dt><dd>{val(d.batteryEnergySoc,'%')}</dd></div>
        <div><dt>Referencia física por Ah (diagnóstico)</dt><dd>{val(d.batterySocAh,'%')}</dd></div>
        <div><dt>Diferencia · escala útil Wh menos Ah convertido</dt><dd>{val(d.batteryEnergyDifferencePp,'pp')}</dd></div>
        <div><dt>Energía restante estimada por Wh</dt><dd>{val(d.batteryEnergyRemainingWh,'kWh',1000)}</dd></div>
        <div><dt>Disponible sobre la reserva · estimación por Wh</dt><dd>{val(d.batteryEnergyAvailableWh,'kWh',1000)}</dd></div>
        <div><dt>Desde la flotación · descargada / recargada</dt><dd>{val(d.batteryEnergyDeliveredWh,'Wh')} / {val(d.batteryEnergyEnteredWh,'Wh')}</dd></div>
        <div><dt>Descarga estimada por cortes</dt><dd>{val(d.batteryEnergyGapEstimatedWh,'Wh')} · {val(d.batteryEnergyGapFilledMinutes,'min')}</dd></div>
        {d.batteryEnergyGapProvisional === true && <div><dt>Autonomía estimada hasta la reserva</dt><dd>{autonomy(d.batteryEnergyGapAutonomyMinutes)}</dd></div>}
        <div><dt>Última flotación base</dt><dd>{when(d.batteryFloatBaseAt)}</dd></div>
        <div><dt>Minutos ESP1 / iSolar</dt><dd>{val(d.batteryEsp1Minutes,'min')} / {val(d.batteryISolarMinutes,'min')}</dd></div>
        <div><dt>Tiempo con potencia estimada</dt><dd>{val(d.batteryEnergyEstimatedPowerMinutes,'min')}</dd></div>
        <div><dt>Ciclos registrados de flotación a flotación</dt><dd>{val(d.batteryEnergyCompletedCount)}</dd></div>
      </dl>
      {!!data?.energyCycles?.length && <details>
        <summary>Últimos ciclos de comparación</summary>
        <ul>{data.energyCycles.map((cycle) => <li key={cycle.endedAt}>
          {when(new Date(cycle.endedAt).toISOString())} · Salida {val(cycle.deliveredWh,'kWh',1000)}, entrada {val(cycle.enteredWh,'kWh',1000)} · Antes de sincronizar: {val(cycle.ahSocBeforeSync,'%')} Ah / {val(100*cycle.remainingWh/cycle.capacityWh,'%')} Wh{cycle.missingMinutes > 0 ? ` · ${val(cycle.missingMinutes,'min')} sin datos` : ''}
        </li>)}</ul>
      </details>}
    </section>}
    {d && <dl>{stats.map(([label, value], index) => <div key={label} className={label === usableBatteryEnergyLabel ? 'battery-reserve-highlight' : index < 2 && d.batterySocWarning ? 'soc-tone-red' : ''}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
    {d && <div><strong>Regla de sincronización al 100 %</strong>
      <p>Flotación a {val(data?.settings.floatV,'V')} (±{val(data?.settings.floatToleranceV,'V')}) y exactamente 0 A medidos. Se exigen diez minutos continuos de flotación con energía de alimentación y una recarga previa medida después de descargar. Un cero aislado o un corte no reinicia el saldo.</p>
      {Array.isArray(d.batteryFloatMissing) && d.batteryFloatMissing.length > 0 &&
        <p>Por confirmar: {d.batteryFloatMissing.map((condition) => conditions[String(condition)]).filter(Boolean).join(', ')}.</p>}
    </div>}
    {d && <details><summary>Registro permanente de consumo</summary>
      <p>Desde {when(d.batteryAccountingSince)} · Solo intervalos con datos. El consumo de la casa incluye todas las fuentes.</p>
      <dl>
        <div><dt>Consumo total de la casa</dt><dd>{val(d.batteryTotalHouseWh,'kWh',1000)}</dd></div>
        <div><dt>Entregado por la batería</dt><dd>{val(d.batteryTotalDischargeWh,'kWh',1000)} · {val(d.batteryTotalDischargeAh,'Ah')}</dd></div>
        <div><dt>Cargado en la batería</dt><dd>{val(d.batteryTotalChargeWh,'kWh',1000)} · {val(d.batteryTotalChargeAh,'Ah')}</dd></div>
        <div><dt>De batería a la casa (atribuible)</dt><dd>{val(d.batteryTotalToHouseWh,'kWh',1000)}</dd></div>
        <div><dt>Consumo y pérdidas del inversor (estimados, solo con batería)</dt><dd>{val(d.batteryTotalInverterLossWh,'kWh',1000)}</dd></div>
        <div><dt>Descarga sin desglose confiable</dt><dd>{val(d.batteryTotalUnallocatedWh,'kWh',1000)}</dd></div>
      </dl>
    </details>}
    {data && <details onToggle={(e) => setChartsOpen(e.currentTarget.open)}><summary>Historial y curva de referencia</summary>
      <p>La curva de voltaje es solo diagnóstica y nunca ajusta el SOC.</p>
      <Suspense fallback={<p>Cargando gráficos…</p>}>
        {charts.map((option, i) => <EChart key={i} className="soc-chart" option={option}/>)}
      </Suspense>
    </details>}
    {draft && <details><summary>Configuración SOC Mi Solar</summary>
      <p>Base útil fija: 9.216 Wh. Los demás ajustes se conservan para el diagnóstico anterior por Ah.</p>
      <div className="soc-inputs">{Object.entries(labels).map(([key, label]) => <label key={key}>{label}<input type="number" step="any" disabled={!canManage || busy || ['nominalWh','reserve','energyChargeEfficiency','floatV'].includes(key)} value={Number.isFinite(draft[key]) ? Number(draft[key]) : ''} onChange={(e) => setDraft({ ...draft, [key]: e.target.valueAsNumber })}/></label>)}</div>
      <h3>Curva de referencia</h3>
      <div className="soc-inputs">{draft.curve.map(([soc, voltage], i) => <div key={i}>
        <label>SOC (%)<input type="number" step="any" disabled={!canManage || busy} value={soc} onChange={(e) => setDraft({ ...draft, curve: draft.curve.map((point, j) => i === j ? [e.target.valueAsNumber, voltage] : point) })}/></label>
        <label>Voltaje (V)<input type="number" step="any" disabled={!canManage || busy} value={voltage} onChange={(e) => setDraft({ ...draft, curve: draft.curve.map((point, j) => i === j ? [soc, e.target.valueAsNumber] : point) })}/></label>
      </div>)}</div>
      {canManage && <div className="soc-inputs">
        <button disabled={busy} onClick={() => void save('settings')}>Guardar parámetros</button>
        <button disabled={busy} onClick={() => void save('restore')}>Restaurar valores predeterminados</button>
      </div>}
      <details><summary>Historial de calibraciones y ajustes</summary>
        <ul>{data?.events.map((event) => <li key={event.at}>{when(event.at)} · {event.kind === 'manual' ? `Calibración a ${val(event.soc,'%')}` : 'Parámetros guardados'}
          {event.settings && <details><summary>Ver valores</summary><pre>{JSON.stringify(event.settings,null,2)}</pre></details>}</li>)}</ul>
      </details>
    </details>}
    {data && <details><summary>Promedios de SOC registrados</summary>
      <div className="soc-inputs">{(['daily','monthly','yearly'] as const).map((period, index) =>
        <div key={period}><h3>{['Diario','Mensual','Anual'][index]}</h3>
          {data.statistics[period].length ? <ul>{data.statistics[period].map((item) =>
            <li key={item.date}>{item.date} · {val(item.average,'%')} ({item.samples} muestras)</li>)}</ul>
          : <p>Sin muestras para este período.</p>}
        </div>)}</div>
    </details>}
  </section>;
}
