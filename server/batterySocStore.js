import { rest } from './archive.js';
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
  await append('sample', (previous, settings) => {
    const state = nextSoc(previous, canonical, source, settings);
    return state && { state, settings };
  });
}

export async function batterySocSnapshot(includeDiagnostic = false, includeComparison = includeDiagnostic) {
  const row = await latest();
  return { settings: row?.settings ?? DEFAULT_SOC,
    telemetry: { ...socTelemetry(row?.state, row?.settings),
      ...(includeComparison ? energyComparisonTelemetry(row?.state, row?.settings) : {}),
      ...(includeDiagnostic ? diagnostic(row) : {}) },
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
    if (!state) return { state, settings: next };
    const newFloat = settings.floatV !== next.floatV || settings.floatToleranceV !== next.floatToleranceV;
    const changedCapacity = settings.effectiveAh !== next.effectiveAh;
    return { state: { ...state, restSince: null, restMinutes: 0, calibrationEvent: null,
      cycle: newFloat || changedCapacity ? null : state.cycle,
      ...(newFloat || changedCapacity ? { soc: null, synchronization: null, calibration: null, method: 'awaiting-float', confidence: 'insufficient' } : {})
    }, settings: next };
  }, actor);
  return { settings: row.settings, telemetry: socTelemetry(row.state, row.settings) };
}

export async function batterySocHistory() {
  const now = new Date();
  const since = new Date(now.getTime() - 366*86_400_000).toISOString();
  const [rows, events, snapshot, days] = await Promise.all([
    rest(`${TABLE}?select=sampled_at,state,settings,algorithm_version&kind=eq.sample&order=sampled_at.desc&limit=576`),
    rest(`${TABLE}?select=recorded_at,kind,state,settings&or=(kind.neq.sample,state->>calibrationEvent.not.is.null)&order=revision.desc&limit=30`),
    batterySocSnapshot(true),
    readBuckets(since, now.toISOString(), 'day')
  ]);
  return {
    ...snapshot,
    points: (rows || []).reverse().map((row) => {
      const settings = upgradeSocSettings(row.settings,row.algorithm_version);
      const sampledAt = Date.parse(row.sampled_at);
      return { at: row.sampled_at, ...socTelemetry(row.state, settings, sampledAt, { historical: true }),
        ...energyComparisonTelemetry(row.state, settings, sampledAt, { historical: true }),
        ...diagnostic(row), batteryCalibrationEvent: row.state?.calibrationEvent ?? null };
    }),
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
  const rows = await rest('rpc/misolar_soc_buckets', {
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
  return { ...result, batteryCapacity: soc, batterySoc: soc, batterySocCalculated: soc,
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
