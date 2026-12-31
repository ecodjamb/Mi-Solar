import { canonicalToLegacy } from './canonicalTelemetry.js';
import { latestCanonical, providerHistory, providerHistorySeries, publicProviderCatalog, SOLAR_PROVIDER } from './providerStore.js';
import { storedForecastForDate } from './solarProjection.js';
import { presentBatteryCanonical, presentSocHistory, isPuertoMontt } from './batterySocStore.js';
import { currentUsefulSoc, publicUsefulSoc, monitorUsefulSoc } from './usableSocStore.js';
import { esp1LiveFeed } from './esp1Live.js';
import { ISOLAR_MAX_AGE_MS, isTelemetryFresh } from '../src/utils/telemetryFreshness.js';

const SITE_TIME_ZONE = 'America/Santiago';
const PUBLIC_REALTIME_FIELDS = [
  'currentTime',
  'pvInputPower1', 'pvInputPower2', 'pvInputVoltage1', 'pvInputCurrent1', 'pvInputVoltage2', 'pvInputCurrent2',
  'acOutputActivePowerTotal', 'acOutputApparentPowerTotal', 'gridPowerInputActiveTotal', 'statusGrid',
  'batteryChargingPower', 'batteryDischargingPower', 'batteryCapacity', 'batteryVoltage', 'batteryCurrent',
  'batterySoc', 'batterySocCalculated', 'batterySocVoltage', 'batterySocWarning', 'batterySocLevel', 'batterySocColor',
  'batteryDisplaySoc', 'batteryDisplaySocMethod', 'batteryDisplayEnergyAvailableWh', 'batteryDisplayEnergyRemainingWh', 'batteryDisplayEnergyIncomplete',
  'batteryFloatBaseAt', 'batteryDisplayGapEstimatedWh', 'batteryDisplayGapProvisional',
  'batteryLow', 'batteryCritical', 'batteryAutonomyMinutes',
  'batteryRemainingWh', 'batteryAvailableWh',
  'batterySocMethod', 'batterySocScale', 'batterySocVersion', 'batterySocSource', 'batteryUsableCapacityWh', 'batterySocConfidence', 'batterySocLastUpdate', 'batteryDataStale', 'batterySocPendingCalibration',
  'batterySocPendingSynchronization', 'batteryFloatState', 'batteryFloatProgress',
  'acOutputVoltage', 'acOutputFrequency', 'inverterTemperature', 'radiatorTemperature', 'statusInverter',
  'fault1', 'warning1', 'workMode', 'outputSourcePriority', 'deviceModel', 'mainCpuFirmware',
  'secondaryCpuFirmware', 'loggerFirmware', 'ratedOutputPowerW', 'ratedOutputPowerVa', 'mpptTrackerCount'
];
const PUBLIC_HISTORY_FIELDS = [
  'currentTime', 'provider', 'aggregateSamples', 'aggregateHours', 'statusGrid', 'batteryCapacity',
  'pvInputPower1', 'pvInputPower2', 'acOutputActivePowerTotal', 'gridPowerInputActiveTotal',
  'batteryChargingPower', 'batteryDischargingPower'
];

function finiteOrValue(value) {
  if (value === null || value === undefined || value === '') return value ?? null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  return typeof value === 'string' || typeof value === 'boolean' ? value : null;
}

function pickPublicFields(source, fields) {
  const result = {};
  for (const field of fields) {
    const value = finiteOrValue(source?.[field]);
    if (value !== null && value !== undefined && value !== '') result[field] = value;
  }
  return result;
}

export function sanitizeMonitorRealtime(canonical) {
  const row = pickPublicFields(canonicalToLegacy(canonical || {}), PUBLIC_REALTIME_FIELDS);
  if (!canonical?.misolar_soc) return row;
  // Monitor 1 firmware reads batteryCapacity; some builds read batterySocCalculated.
  // Keep those names but publish only the Puerto Montt Wh model on this public feed.
  const soc = row.batteryDisplaySocMethod === 'wh' && Number.isFinite(row.batteryDisplaySoc)
    ? monitorUsefulSoc(row.batteryDisplaySoc) : null;
  return { ...row, batteryDisplaySoc:soc,batteryCapacity: soc, batterySoc: soc, batterySocCalculated: soc };
}

export function sanitizeMonitorHistory(row) {
  const result=pickPublicFields(row || {}, PUBLIC_HISTORY_FIELDS);
  if(row?.batterySocScale==='usable') result.batteryCapacity=monitorUsefulSoc(row.batteryCapacity);
  return result;
}

function chileDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: SITE_TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
}

function addDays(date, days) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function zonedParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

function timeZoneOffsetMs(date, timeZone) {
  const parts = zonedParts(date, timeZone);
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second) - date.getTime();
}

function zonedMidnightUtc(date, timeZone = SITE_TIME_ZONE) {
  const [year, month, day] = date.split('-').map(Number);
  let guess = new Date(Date.UTC(year, month - 1, day));
  for (let index = 0; index < 2; index += 1) {
    guess = new Date(Date.UTC(year, month - 1, day) - timeZoneOffsetMs(guess, timeZone));
  }
  return guess.toISOString();
}

function sampleTime(sample) {
  const parsed = Date.parse(sample?.sampled_at || sample?.canonical?.time?.sampled_at_utc || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function hasMonitorTelemetry(sample, now) {
  const data = sample?.canonical;
  const time = sampleTime(sample);
  // Validate the original readings before canonicalToLegacy can turn missing
  // values into zero. A complete, explicitly measured idle sample is valid.
  return !!data && time > 0 && time <= now.getTime() + 60_000 &&
    data.time?.timestamp_valid !== false && data.quality?.energy_balance?.status !== 'inconsistent' &&
    Number.isFinite(data.pv?.total_power) && Number.isFinite(data.load?.active_power) && Number.isFinite(data.battery?.power);
}

export async function freshestSavedSample(site, now, { readLatest = latestCanonical, readHistory = providerHistory } = {}) {
  const enabled = (site.providers || []).filter((item) => item.enabled && item.provider === SOLAR_PROVIDER).map((item) => item.provider);
  const selectLatest = (entries) => entries.filter(({sample}) => hasMonitorTelemetry(sample, now))
    .sort((a,b) => sampleTime(b.sample)-sampleTime(a.sample))[0] || null;
  const samples = await Promise.all(enabled.map(async (provider) => ({
    provider,
    sample: await readLatest(site.id, provider).catch(() => null)
  })));
  const latest = selectLatest(samples);
  if (latest && isTelemetryFresh('isolar',sampleTime(latest.sample),now.getTime())) return latest;
  // No extra reads while a recent complete snapshot exists. If it is absent
  // or stale, try the saved history of providers with incomplete latest rows.
  const from = new Date(now.getTime()-6*60*60_000).toISOString();
  const to = now.toISOString();
  const saved = await Promise.all(samples.filter(({sample}) => !hasMonitorTelemetry(sample, now)).map(async ({provider}) => {
    const rows = await readHistory(site.id, provider, from, to, 120).catch(() => []);
    return rows.map((sample) => ({ provider, sample }));
  }));
  return selectLatest([...samples, ...saved.flat()]);
}

async function publicSiteSnapshot(site, today, from, to, now) {
  const latest = await freshestSavedSample(site, now);
  const pm=isPuertoMontt(site.id);
  const esp=pm?await esp1LiveFeed(now.getTime()).then(v=>v.sites['puerto-montt']).catch(()=>null):null;
  const socOnly=pm?await currentUsefulSoc(undefined,now.getTime()).then(v=>publicUsefulSoc(v?.telemetry)).catch(()=>({})):{};
  if (!latest&&!esp) {
    return { id: site.id, key: site.siteKey, name: site.name, available: false, realtime: socOnly, history: [], forecastTodayKwh: null };
  }
  if(!latest&&esp)return {id:site.id,key:site.siteKey,name:site.name,available:true,provider:'esp1',sampledAt:esp.sampledAt,
    realtime:{...pickPublicFields(esp.realtime,PUBLIC_REALTIME_FIELDS),...socOnly},history:[],forecastTodayKwh:null};
  const fresh = isTelemetryFresh('isolar',sampleTime(latest.sample),now.getTime());
  const [history, forecast, canonical] = await Promise.all([
    providerHistorySeries(site.siteKey, latest.provider, from, to, 'hour')
      .then((rows) => presentSocHistory(site.id, rows, from, to, 'hour')).catch(() => []),
    storedForecastForDate(site.siteKey, today).catch(() => null),
    fresh ? presentBatteryCanonical(site.id, latest.sample.canonical) : null
  ]);
  return {
    id: site.id,
    key: site.siteKey,
    name: site.name,
    available: fresh||!!esp,
    stale: !fresh&&!esp,
    provider: fresh?latest.provider:esp?'esp1':latest.provider,
    sampledAt: fresh?new Date(sampleTime(latest.sample)).toISOString():esp?.sampledAt??new Date(sampleTime(latest.sample)).toISOString(),
    realtime: fresh?{...sanitizeMonitorRealtime(canonical),...socOnly}:esp?{...pickPublicFields(esp.realtime,PUBLIC_REALTIME_FIELDS),...socOnly}:socOnly,
    history: history.map(sanitizeMonitorHistory),
    forecastTodayKwh: forecast?.forecastKwh != null && forecast.forecastKwh !== '' && Number.isFinite(Number(forecast.forecastKwh)) ? Number(forecast.forecastKwh) : null
  };
}

/**
 * Resumen público, estrictamente de solo lectura. Lee únicamente muestras ya
 * respaldadas por Mi Solar: nunca autentica, sincroniza ni consulta proveedores.
 */
export async function publicMonitorSnapshot(now = new Date()) {
  const today = chileDate(now);
  const from = zonedMidnightUtc(today);
  const to = zonedMidnightUtc(addDays(today, 1));
  const catalog = await publicProviderCatalog();
  const sites = await Promise.all(catalog.map((site) => publicSiteSnapshot(site, today, from, to, now)));
  return {
    readOnly: true,
    generatedAt: now.toISOString(),
    date: today,
    refreshAfterSeconds: 60,
    staleAfterSeconds: ISOLAR_MAX_AGE_MS/1000,
    sites
  };
}

/** Live browser polling: no history, forecast or provider sync. */
export async function publicMonitorLiveSnapshot(now = new Date(), {
  catalog = publicProviderCatalog, readLatest = latestCanonical, present = presentBatteryCanonical
} = {}) {
  const sites = await Promise.all((await catalog()).filter(site =>
    site.providers?.some(item => item.enabled && item.provider === SOLAR_PROVIDER)
  ).map(async site => {
    const sample = await readLatest(site.id, SOLAR_PROVIDER, { latestOnly: true });
    const pm=isPuertoMontt(site.id);
    const socOnly=pm?await currentUsefulSoc(undefined,now.getTime()).then(v=>publicUsefulSoc(v?.telemetry)).catch(()=>({})):{};
    if (!hasMonitorTelemetry(sample, now)) return pm?{key:site.siteKey,available:false,stale:true,realtime:socOnly}:null;
    const fresh = isTelemetryFresh('isolar',sampleTime(sample),now.getTime());
    return {
      key: site.siteKey,
      available: fresh,
      stale: !fresh,
      sampledAt: new Date(sampleTime(sample)).toISOString(),
      realtime: fresh ? {...sanitizeMonitorRealtime(await present(site.id, sample.canonical)),...socOnly} : socOnly
    };
  }));
  return { readOnly: true, refreshAfterSeconds: 120, staleAfterSeconds: ISOLAR_MAX_AGE_MS/1000, sites: sites.filter(Boolean) };
}
