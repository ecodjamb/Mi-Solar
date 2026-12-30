import crypto from 'node:crypto';
import { findSiteId, rest } from './archive.js';
import { batterySocSnapshot, isPuertoMontt } from './batterySocStore.js';
import { isTelemetryFresh } from '../src/utils/telemetryFreshness.js';

const PLACEHOLDER = '--';
const TZ = 'America/Santiago';

function formatKw(value) {
  if (value == null || value === '') return PLACEHOLDER;
  const watts = Number(value);
  return Number.isFinite(watts)
    ? `${(watts / 1000).toFixed(1).replace('.', ',')} kW`
    : PLACEHOLDER;
}

function formatPercent(value) {
  if (value == null || value === '') return PLACEHOLDER;
  const percent = Number(value);
  return Number.isFinite(percent) ? `${Math.round(percent)} %` : PLACEHOLDER;
}

function emptySnapshot() {
  return {
    sitio: 'El Arrayán', generacion: PLACEHOLDER, consumo: PLACEHOLDER,
    bateria: PLACEHOLDER, red: PLACEHOLDER, carga: PLACEHOLDER,
    descarga: PLACEHOLDER, pv1: PLACEHOLDER, pv2: PLACEHOLDER,
    solarActivo: false, consumoActivo: false, bateriaActivo: false,
    bateriaDireccion: 'SIN FLUJO', redActivo: false, redDireccion: 'SIN INTERCAMBIO',
    generadoHoy: PLACEHOLDER, esperadoHoy: PLACEHOLDER,
    progresoSolar: '0%', progresoSolarValor: 0, tienePronostico: false,
    estado: 'Sin datos', hora: '--:--', origen: 'archivo Mi Solar',
    disponible: false, sampledAt: null
  };
}

export function authorizedAlexaWidgetRequest(headers, secret = process.env.ALEXA_WIDGET_TOKEN) {
  const bearer = String(headers?.authorization || '');
  if (!secret || !bearer.startsWith('Bearer ')) return false;
  const provided = bearer.slice(7);
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(String(secret), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Lee únicamente el archivo ya almacenado. Nunca invoca i.Solar ni WatchPower.
export async function readAlexaWidgetSnapshot({
  deviceSn = process.env.ALEXA_WIDGET_DEVICE_SN,
  lookupSite = findSiteId,
  query = rest,
  now = new Date()
} = {}) {
  if (!/^\d{8,20}$/.test(String(deviceSn || ''))) {
    const error = new Error('Configura ALEXA_WIDGET_DEVICE_SN con el número de serie del inversor.');
    error.status = 503;
    throw error;
  }
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_PUBLISHABLE_KEY || !process.env.MISOLAR_DB_KEY) {
    const error = new Error('El archivo permanente no está configurado.');
    error.status = 503;
    throw error;
  }
  const siteId = await lookupSite(String(deviceSn));
  if (!siteId) return emptySnapshot();
  const puertoMontt = isPuertoMontt(siteId) && isPuertoMontt(deviceSn);
  const path = `energy_samples?site_id=eq.${encodeURIComponent(siteId)}&select=sample_at,solar_w,pv1_w,pv2_w,load_w,grid_w,grid_active,battery_soc,battery_charge_w,battery_discharge_w&order=sample_at.desc&limit=1`;
  const rows = await query(path);
  const sample = Array.isArray(rows) ? rows[0] : null;
  if (!sample) return emptySnapshot();
  const estimated = puertoMontt ? await batterySocSnapshot().then((v) => v.telemetry).catch(() => null) : null;
  const dayStart = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
  const dailyRows = await query(`energy_hourly?site_id=eq.${encodeURIComponent(siteId)}&bucket_at=gte.${encodeURIComponent(`${dayStart}T00:00:00-03:00`)}&select=pv1_w,pv2_w,coverage_hours&order=bucket_at.asc&limit=48`);
  const generatedToday = (Array.isArray(dailyRows) ? dailyRows : []).reduce((total, row) => {
    const hours = Math.max(0, Number(row?.coverage_hours) || 0);
    return total + (Math.max(0, Number(row?.pv1_w) || 0) + Math.max(0, Number(row?.pv2_w) || 0)) * hours / 1000;
  }, 0);
  const sampleMs = Date.parse(sample.sample_at);
  if (!isTelemetryFresh('isolar',sampleMs,now.getTime())) return {
    ...emptySnapshot(),
    sitio: puertoMontt ? 'Puerto Montt' : 'El Arrayán',
    generadoHoy: `${generatedToday.toFixed(1).replace('.', ',')} kWh`,
    estado: 'Dato atrasado',
    sampledAt: sample.sample_at
  };
  const gridActive = sample.grid_active === true || sample.grid_active === 1 || sample.grid_active === '1';
  const gridWatts = gridActive ? Number(sample.grid_w) || 0 : 0;
  const charging = Math.max(0, Number(sample.battery_charge_w) || 0);
  const discharging = Math.max(0, Number(sample.battery_discharge_w) || 0);
  const solar = Math.max(0, Number(sample.solar_w) || 0);
  const load = Math.max(0, Number(sample.load_w) || 0);
  return {
    sitio: puertoMontt ? 'Puerto Montt' : 'El Arrayán', generacion: formatKw(solar),
    pv1: formatKw(sample.pv1_w), pv2: formatKw(sample.pv2_w),
    consumo: formatKw(load), bateria: formatPercent(puertoMontt ? estimated?.batterySoc : sample.battery_soc),
    ...(puertoMontt ? { bateriaColor: estimated?.batterySocColor ?? null, bateriaDesactualizada: estimated?.batteryDataStale ?? true } : {}),
    red: formatKw(Math.abs(gridWatts)), carga: formatKw(charging),
    descarga: formatKw(discharging),
    solarActivo: solar > 20, consumoActivo: load > 20,
    bateriaActivo: charging > 20 || discharging > 20,
    bateriaDireccion: charging > 20 ? 'CARGANDO' : discharging > 20 ? 'ENTREGANDO' : 'SIN FLUJO',
    redActivo: gridActive && Math.abs(gridWatts) > 50,
    redDireccion: !gridActive || Math.abs(gridWatts) <= 50
      ? 'SIN INTERCAMBIO'
      : gridWatts < 0 ? 'EXPORTANDO A LA RED' : 'IMPORTANDO DE LA RED',
    generadoHoy: `${generatedToday.toFixed(1).replace('.', ',')} kWh`,
    esperadoHoy: PLACEHOLDER, progresoSolar: '0%', progresoSolarValor: 0,
    tienePronostico: false, estado: 'Actualizado',
    hora: Number.isFinite(sampleMs) ? new Intl.DateTimeFormat('es-CL', {
      timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(new Date(sampleMs)) : '--:--',
    origen: 'archivo Mi Solar', disponible: true, sampledAt: sample.sample_at
  };
}
