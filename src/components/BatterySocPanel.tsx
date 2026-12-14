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
  events: { at: string; kind: string; method?: string; soc?: number; settings?: Settings }[];
  statistics: Record<'daily' | 'monthly' | 'yearly', { date: string; average: number; samples: number }[]>;
};
const labels: Record<string, string> = {
  batteries: 'Número de baterías', series: 'Baterías en serie', parallel: 'Ramas en paralelo',
  individualAh: 'Capacidad individual (Ah)', nominalAh: 'Capacidad nominal (Ah)', effectiveAh: 'Capacidad efectiva (Ah)',
  nominalV: 'Voltaje nominal (V)', nominalWh: 'Energía nominal (Wh)', floatV: 'Flotación (V)',
  absorptionV: 'Absorción de referencia (V)', floatToleranceV: 'Tolerancia de flotación (± V)',
  resistanceOhm: 'Resistencia equivalente experimental (Ω)', restA: 'Corriente máxima de reposo (A)',
  restMinutes: 'Reposo mínimo (min)', averageMinutes: 'Promedio de voltaje (min)', efficiency: 'Eficiencia (0,99 = 99 %)',
  low: 'Alerta baja (%)', reserve: 'Reserva (%)', critical: 'Alerta crítica (%)', maxGapMinutes: 'Intervalo máximo integrable (min)'
};
const methods: Record<string, string> = {
  'voltage-initial': 'Estimación inicial por voltaje', 'voltage-only': 'Estimación progresiva por voltaje sin corriente',
  'rest-voltage': 'Corrección por voltaje en reposo', 'coulomb': 'Integración de corriente DC', 'held': 'Último valor conservado',
  'full': 'Carga completa confirmada', 'manual': 'Calibración manual', 'unavailable': 'Sin datos suficientes'
};
const when = (x: unknown) => typeof x === 'string' ? new Date(x).toLocaleString('es-CL', { timeZone: 'America/Santiago' }) : '—';
const val = (x: unknown, unit = '', divisor = 1) => typeof x === 'number'
  ? `${(x/divisor).toLocaleString('es-CL', { maximumFractionDigits: 2 })}${unit ? ' '+unit : ''}` : '—';
const autonomy = (x: unknown) => x == null ? 'No aplicable' : val(x,'min');
const phases: Record<string,string> = {
  synchronized: 'SOC sincronizado al 100 %', 'float-confirmed': 'Flotación confirmada', 'float-pending': 'Flotación pendiente de confirmación',
  'near-full': 'Carga próxima a completarse', charging: 'Cargando', discharging: 'Descargando', rest: 'Reposo', insufficient: 'Datos insuficientes'
};
const conditions: Record<string,string> = {
  telemetry: 'voltaje y corriente recientes', voltage: 'voltaje de flotación', current: 'corriente de entrada entre 0 y 0,5 A', 'prior-charge': 'carga previa',
  'charger-evidence': 'evidencia del cargador o energía disponible', 'new-cycle': 'un nuevo ciclo de descarga y carga'
};
function options(points: Point[], series: [string, string][], unit: string, divisor = 1) {
  return {
    tooltip: { trigger: 'axis', confine: true }, legend: { type: 'scroll', textStyle: { color: '#c5d6df' } },
    grid: { top: 40, left: 55, right: 20, bottom: 57 },
    xAxis: { type: 'time', axisLabel: { color: '#b3c7d0' } },
    yAxis: { type: 'value', name: unit, axisLabel: { color: '#b3c7d0' } },
    dataZoom: [{ type: 'inside', zoomOnMouseWheel: 'ctrl' }, { type: 'slider', height: 15, bottom: 6 }],
    series: series.map(([name, field]) => ({ type: field === 'sync' ? 'scatter' : 'line', name,
      showSymbol: field === 'sync', symbolSize: 10,
      data: points.map((p) => [p.at, typeof p[field] === 'number' ? p[field]/divisor : null]) }))
  };
}

export default function BatterySocPanel({ deviceSn, canManage }: { deviceSn: string; canManage: boolean }) {
  const [data, setData] = useState<Payload | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [initial, setInitial] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [chartsOpen, setChartsOpen] = useState(false);
  const path = `devices/${encodeURIComponent(deviceSn)}/battery-soc`;
  async function load() {
    const next = await api<Payload>(`${path}/history`);
    setData(next);
    setDraft(next.settings);
  }
  useEffect(() => { void load().catch((e: Error) => setStatus(e.message)); }, [path]);
  async function save(action: string) {
    if (busy || (action === 'manual' && !initial.trim())) return;
    setBusy(true);
    setStatus('');
    try {
      const confirm = ['manual','rest'].includes(action);
      if (confirm && !window.confirm(action === 'manual' ? `¿Establecer el SOC en ${initial} %?` : '¿Recalibrar usando el voltaje en reposo?')) return;
      await api(`${path}/settings`, { method: 'PATCH', body: JSON.stringify({ action, settings: draft, soc: Number(initial), confirm }) });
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
      [['SOC Mi Solar','batterySocCalculated'],['Voltronic (diagnóstico)','batterySocInverter'],['Voltaje directo','batterySocVoltage'],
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
    ['SOC', val(d.batterySoc,'%')], ['Voltaje directo', val(d.batterySocVoltage,'%')],
    ['SOC original (diagnóstico)', val(d.batterySocInverter,'%')], ['Diferencia Mi Solar − Voltronic', val(d.batterySocDifference,'pp')],
    ['SOC por voltaje compensado', val(d.batterySocCompensated,'%')],
    ['Estado', ({ charging: 'Cargando', discharging: 'Descargando', rest: 'Reposo', unknown: 'Desconocido' })[String(d.batteryState)] || '—'],
    ['Confianza', ({ high: 'Alta', medium: 'Media', low: 'Baja', insufficient: 'Datos insuficientes' })[String(d.batterySocConfidence)] || '—'],
    ['Método', methods[String(d.batterySocMethod)] || '—'], ['Voltaje', val(d.batteryVoltage,'V')],
    ['Voltaje promedio', val(d.batteryVoltageAverage,'V')], ['Corriente (+ entrega / − carga)', val(d.batteryCurrent,'A')],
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
    ['Última sincronización automática', when(synchronization?.at)],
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
    {d && <dl>{stats.map(([label, value], index) => <div key={label} className={label === usableBatteryEnergyLabel ? 'battery-reserve-highlight' : index < 2 && d.batterySocWarning ? 'soc-tone-red' : ''}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
    {d && <div><strong>Regla de sincronización al 100 %</strong>
      <p>Flotación a {val(data?.settings.floatV,'V')} (±{val(data?.settings.floatToleranceV,'V')}) y corriente de entrada entre 0 y 0,5 A. Se verifica con cada muestra nueva.</p>
      {Array.isArray(d.batteryFloatMissing) && d.batteryFloatMissing.length > 0 &&
        <p>Por confirmar: {d.batteryFloatMissing.map((condition) => conditions[String(condition)]).filter(Boolean).join(', ')}.</p>}
    </div>}
    {data && <details onToggle={(e) => setChartsOpen(e.currentTarget.open)}><summary>Historial y curva de referencia</summary>
      <p>La curva representa voltaje en reposo. Con carga o descarga, su equivalencia tiene menor confiabilidad.</p>
      <Suspense fallback={<p>Cargando gráficos…</p>}>
        {charts.map((option, i) => <EChart key={i} className="soc-chart" option={option}/>)}
      </Suspense>
    </details>}
    {draft && <details><summary>Configuración SOC Mi Solar</summary>
      <p>Los ajustes se aplican a la estimación de Mi Solar. Reserva de autonomía: {draft.reserve} %.</p>
      <div className="soc-inputs">{Object.entries(labels).map(([key, label]) => <label key={key}>{label}<input type="number" step="any" disabled={!canManage || busy} value={Number.isFinite(draft[key]) ? Number(draft[key]) : ''} onChange={(e) => setDraft({ ...draft, [key]: e.target.valueAsNumber })}/></label>)}</div>
      <label><input type="checkbox" checked={draft.compensatedCorrection} disabled={!canManage || busy}
        onChange={(e) => setDraft({ ...draft, compensatedCorrection: e.target.checked })}/> Permitir corrección en reposo con resistencia de alta confianza</label>
      <h3>Curva de referencia</h3>
      <div className="soc-inputs">{draft.curve.map(([soc, voltage], i) => <div key={i}>
        <label>SOC (%)<input type="number" step="any" disabled={!canManage || busy} value={soc} onChange={(e) => setDraft({ ...draft, curve: draft.curve.map((point, j) => i === j ? [e.target.valueAsNumber, voltage] : point) })}/></label>
        <label>Voltaje (V)<input type="number" step="any" disabled={!canManage || busy} value={voltage} onChange={(e) => setDraft({ ...draft, curve: draft.curve.map((point, j) => i === j ? [soc, e.target.valueAsNumber] : point) })}/></label>
      </div>)}</div>
      {canManage && <div className="soc-inputs">
        <button disabled={busy} onClick={() => void save('settings')}>Guardar parámetros</button>
        <button disabled={busy} onClick={() => void save('restore')}>Restaurar valores predeterminados</button>
        <button disabled={busy} onClick={() => void save('rest')}>Recalibrar en reposo</button>
        <label>SOC inicial (%)<input type="number" min="0" max="100" step="any" value={initial} onChange={(e) => setInitial(e.target.value)}/></label>
        <button disabled={busy || !initial.trim()} onClick={() => void save('manual')}>Establecer SOC</button>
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
