import { rest } from './archive.js';
import { currentUsefulSoc, recordUsefulISolar, usefulSocHistory, historicalUsefulSoc } from './usableSocStore.js';
import { PM_CAPACITY_WH, PM_RESERVE_WH, PM_USABLE_WH, PM_CHARGE_EFFICIENCY } from './usableSoc.js';
import { DEFAULT_SOC, energyComparisonTelemetry, nextSoc, SOC_VERSION, socTelemetry, upgradeSocSettings, validateSocConfig } from './batterySoc.js';

export const PUERTO_MONTT_SITE = 3;
const TABLE = 'puerto_montt_soc';
export function isPuertoMontt(reference) {
  return ['3', 'site:3', '96322507118828'].includes(String(reference));
}

async function latest() {
  const rows = await rest(`${TABLE}?select=revision,state,settings,algorithm_version&order=revision.desc&limit=1`);
  const row = rows?.[0];
  return row && { ...row, settings: upgradeSocSettings(row.settings,row.algorithm_version) };
}

async function append(kind, transform, actor = null) {
  // The revision primary key is a cross-instance compare-and-swap.
  for (let attempt=0;attempt<4;attempt++) {
    const previous = await latest();
    const next = transform(previous?.state ?? null, previous?.settings ?? DEFAULT_SOC);
    if (!next) return;
    const rows = await rest(`${TABLE}?on_conflict=revision`, {
      method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
      body: JSON.stringify({ revision: Number(previous?.revision || 0)+1, kind, actor,
        sampled_at: kind === 'sample' ? new Date(next.state.time).toISOString() : null,
        state: next.state, settings: next.settings, algorithm_version: SOC_VERSION })
    });
    if (rows?.length) return rows[0];
  }
  throw Object.assign(new Error('Hubo otra actualización del SOC. Intenta nuevamente.'), { status: 409 });
}

export async function recordBatterySoc(site, canonical, source) {
  if (!isPuertoMontt(site.id) || !isPuertoMontt(site.device_sn) || canonical.quality?.energy_balance?.status === 'inconsistent') return;
  // The previous Ah engine stays diagnostic, not an alternate visible SOC.
  if(source==='isolar') await recordUsefulISolar(canonical).catch(error=>console.error('[PM SOC] respaldo iSolar',String(error?.message||error)));
  await append('sample', (previous, settings) => {
    const state = nextSoc(previous, canonical, source, settings);
    return state && { state, settings };
  });
}

export async function batterySocSnapshot(includeDiagnostic = false, includeComparison = includeDiagnostic) {
  const [row, useful] = await Promise.all([latest(),currentUsefulSoc()]);
  const legacy=socTelemetry(row?.state,row?.settings);
  const diagnostics={batterySocAh:legacy.batterySoc,batterySocAhRemainingWh:legacy.batteryRemainingWh};
  return { settings: row?.settings ?? DEFAULT_SOC, socStartedAt:useful?.startedAt??null,
    telemetry: { ...legacy,
      ...(includeComparison ? energyComparisonTelemetry(row?.state, row?.settings) : {}),
      ...(includeDiagnostic ? diagnostic(row) : {}), ...diagnostics,
      ...(useful?.telemetry??{batterySoc:null,batterySocCalculated:null,batteryDisplaySoc:null,batteryDisplaySocMethod:null,batteryDataStale:true}),
      batteryEnergyDifferencePp:useful?.telemetry?.batterySoc==null||legacy.batterySoc==null?null:
        useful.telemetry.batterySoc-Math.max(0,Math.min(100,(legacy.batterySoc/100*PM_CAPACITY_WH-PM_RESERVE_WH)/PM_USABLE_WH*100)) },
    ...(includeComparison ? { energyCycles: row?.state?.energyComparison?.completed ?? [] } : {}) };
}

export async function configureBatterySoc(input, actor) {
  if (['manual','rest'].includes(input.action)) {
    throw Object.assign(new Error('El SOC solo se sincroniza con una lectura válida de flotación.'), { status: 409 });
  }
  if (!['restore','settings'].includes(input.action)) {
    throw Object.assign(new Error('Acción SOC inválida.'), { status: 400 });
  }
  const row = await append('settings', (state, settings) => {
    const next = input.action === 'restore' ? DEFAULT_SOC : validateSocConfig(input.settings);
    if(next.nominalWh!==PM_CAPACITY_WH||next.reserve!==20||next.energyChargeEfficiency!==PM_CHARGE_EFFICIENCY||next.floatV!==27.4)
      throw Object.assign(new Error('Base SOC útil fija: 11.520 Wh, reserva 20%, eficiencia 95% y flotación 27,4 V.'),{status:400});
    if (!state) return { state, settings: next };
    const newFloat = settings.floatV !== next.floatV || settings.floatToleranceV !== next.floatToleranceV;
    const changedCapacity = settings.effectiveAh !== next.effectiveAh;
    return { state: { ...state, restSince: null, restMinutes: 0, calibrationEvent: null,
      cycle: newFloat || changedCapacity ? null : state.cycle,
      ...(newFloat || changedCapacity ? { soc: null, synchronization: null, calibration: null, method: 'awaiting-float', confidence: 'insufficient' } : {})
    }, settings: next };
  }, actor);
  return batterySocSnapshot(true);
}

export async function batterySocHistory() {
  const now = new Date();
  const since = new Date(now.getTime() - 366*86_400_000).toISOString();
  const [rows, events, snapshot, days, newPoints] = await Promise.all([
    rest(`${TABLE}?select=sampled_at,state,settings,algorithm_version&kind=eq.sample&order=sampled_at.desc&limit=576`),
    rest(`${TABLE}?select=recorded_at,kind,state,settings&or=(kind.neq.sample,state->>calibrationEvent.not.is.null)&order=revision.desc&limit=30`),
    batterySocSnapshot(true),
    readBuckets(since, now.toISOString(), 'day'), usefulSocHistory()
  ]);
  return {
    ...snapshot,
    points: [...(rows || []).reverse().filter(row=>!snapshot.socStartedAt||Date.parse(row.sampled_at)<Date.parse(snapshot.socStartedAt)).map((row) => {
      const settings = upgradeSocSettings(row.settings,row.algorithm_version);
      const sampledAt = Date.parse(row.sampled_at);
      const legacy=socTelemetry(row.state, settings, sampledAt, { historical: true });
      const soc=historicalUsefulSoc(row.state);
      return { at: row.sampled_at, ...legacy,
        ...energyComparisonTelemetry(row.state, settings, sampledAt, { historical: true }),
        ...diagnostic(row), batterySocAh:legacy.batterySoc,
        batteryDisplaySoc:soc,batterySoc:soc,batterySocCalculated:soc,batteryEnergySoc:soc,
        batteryCalibrationEvent: row.state?.calibrationEvent ?? null };
    }),...newPoints],
    events: (events || []).map(({ recorded_at: at, kind, state, settings }) => ({ at, kind: state?.calibrationEvent ? 'manual' : kind, method: state?.method, soc: state?.soc, settings: kind === 'settings' ? settings : undefined })),
    statistics: {
      daily: summarize(days, 10),
      monthly: summarize(days, 7),
      yearly: summarize(days, 4)
    }
  };
}

function diagnostic(row) {
  const original = row?.state?.inverterSoc ?? null;
  const soc = row?.state?.soc ?? null;
  return { batterySocInverter: original, batterySocDifference: soc == null || original == null ? null : soc-original };
}

function summarize(rows, digits) {
  const buckets = new Map();
  for (const row of rows) {
    if (row.soc == null || !Number(row.samples)) continue;
    const date = bucketTime(row.bucket_at,'day').slice(0,digits);
    const total = buckets.get(date) || { samples: 0, sum: 0 };
    total.samples += Number(row.samples);
    total.sum += Number(row.samples)*Number(row.soc);
    buckets.set(date,total);
  }
  return [...buckets].map(([date, total]) => ({ date, average: total.sum/total.samples, samples: total.samples })).reverse();
}

export async function presentBatteryCanonical(site, canonical) {
  if (!isPuertoMontt(site) || !canonical) return canonical;
  const { telemetry } = await batterySocSnapshot().catch(() => ({ telemetry: socTelemetry(null) }));
  return { ...canonical, battery: { ...canonical.battery, soc: telemetry.batterySoc }, misolar_soc: telemetry };
}

export async function presentProviderResult(result, site) {
  if (!Array.isArray(result?.devices)) return result;
  return { ...result, devices: await Promise.all(result.devices.map(async (device) => ({
    ...device, canonical: await presentBatteryCanonical(device.siteId ?? site, device.canonical)
  }))) };
}

function bucketTime(at, resolution) {
  const date = new Date(at);
  if (resolution === 'day') return date.toLocaleDateString('en-CA', { timeZone: 'America/Santiago' });
  return Math.floor(date.getTime() / (resolution === 'minute' ? 60_000 : 3_600_000));
}

async function readBuckets(from, to, resolution) {
  const rows = await rest('rpc/misolar_pm_soc_v4_buckets', {
    method: 'POST', body: JSON.stringify({ p_from: from, p_to: to, p_resolution: resolution })
  }).catch(() => []);
  return rows || [];
}

export async function batterySocBuckets(site, from, to, resolution) {
  if (!isPuertoMontt(site)) return null;
  const rows = await readBuckets(from, to, resolution);
  return new Map(rows.map((r) => [bucketTime(r.bucket_at,resolution), r.soc == null ? null : Number(r.soc)]));
}

export function presentSocRow(row, soc) {
  const result = { ...row };
  for (const key of ['batteryCapacity','batterySoc','soc','batteryPercent']) delete result[key];
  return { ...result, batteryCapacity: soc, batterySoc: soc, batterySocCalculated: soc, batteryDisplaySoc:soc, batterySocScale:'usable',batteryDisplaySocMethod:'wh',
    batteryDisplayEnergyAvailableWh:soc==null?null:soc/100*PM_USABLE_WH,
    batterySocWarning: soc != null && soc < 30 };
}

export async function presentSocHistory(site, rows, from, to, resolution = 'minute', timestamp = (row) => row.currentTime) {
  const buckets = await batterySocBuckets(site, from, to, resolution);
  if (!buckets) return rows;
  return rows.map((row) => {
    const value = String(timestamp(row) || '').replace(/\//g,'-').replace(' ','T');
    const at = /Z$|[+-]\d{2}:?\d{2}$/i.test(value) ? value : value+'+08:00';
    return presentSocRow(row, buckets.get(bucketTime(at,resolution)) ?? null);
  });
}
