export const SOC_VERSION = '2.0.0';
const legacyCurve = [[0,23],[5,23.8],[10,24.7],[15,25.15],[20,25.6],[30,25.85],[40,26],[50,26.1],[60,26.2],[70,26.35],[80,26.5],[90,26.7],[95,26.9],[100,27.2]];
export const DEFAULT_SOC = Object.freeze({
  batteries: 6, series: 2, parallel: 3, individualAh: 150,
  nominalAh: 450, effectiveAh: 450, nominalV: 25.6, nominalWh: 11520,
  floatV: 27.4, absorptionV: 28.8, fullV: 28.6, taperA: 9, fullMinutes: 30,
  floatToleranceV: .15, resistanceOhm: .005, compensatedCorrection: false,
  restA: 4.5, restMinutes: 60, averageMinutes: 5, efficiency: .99,
  low: 25, reserve: 20, critical: 10, maxGapMinutes: 16,
  curve: [[0,20],[5,23],[10,24.1],[15,24.9],[20,25.65],[30,25.85],[40,26],[50,26.1],[60,26.2],[70,26.35],[80,26.55],[90,26.7],[95,26.8],[100,27.2]]
});

export const SOC_LIMITS = {
  batteries: [1,100], series: [1,20], parallel: [1,20], individualAh: [1,5000],
  nominalAh: [1,50000], effectiveAh: [1,50000], nominalV: [20,32], nominalWh: [20,1600000],
  floatV: [20,32], absorptionV: [20,32], fullV: [20,32], taperA: [.1,100],
  fullMinutes: [1,120], floatToleranceV: [.02,.4], resistanceOhm: [.0001,.03], restA: [.01,20], restMinutes: [5,720], averageMinutes: [1,60],
  efficiency: [.5,1], low: [0,100], reserve: [0,100], critical: [0,100], maxGapMinutes: [1,60]
};

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
const minute = 60_000;
const dayKey = (time) => new Date(time).toLocaleDateString('en-CA', { timeZone: 'America/Santiago' });

export function upgradeSocSettings(settings, version) {
  const upgraded = { ...DEFAULT_SOC, ...settings };
  if (version !== SOC_VERSION) {
    if (JSON.stringify(upgraded.curve) === JSON.stringify(legacyCurve)) upgraded.curve = DEFAULT_SOC.curve;
    if (upgraded.fullMinutes === 15) upgraded.fullMinutes = 30;
  }
  return upgraded;
}

export function validateSocConfig(input) {
  const config = { ...DEFAULT_SOC };
  const invalid = () => { throw Object.assign(new Error('Revisa los límites y la coherencia de los parámetros SOC.'), { status: 400 }); };
  for (const [key, [min, max]] of Object.entries(SOC_LIMITS)) {
    const value = Object.hasOwn(input || {}, key) ? input[key] : config[key];
    if (!finite(value) || value < min || value > max) invalid();
    config[key] = value;
  }
  config.curve = input?.curve ?? DEFAULT_SOC.curve;
  if (input?.compensatedCorrection != null && typeof input.compensatedCorrection !== 'boolean') invalid();
  config.compensatedCorrection = input?.compensatedCorrection ?? false;
  if (!Array.isArray(config.curve) || config.curve.length !== DEFAULT_SOC.curve.length ||
      config.curve.some((p, i, all) => !Array.isArray(p) || p.length !== 2 || !finite(p[0]) || p[0] < 0 || p[0] > 100 ||
        !finite(p[1]) || p[1] < 18 || p[1] > 33 || (i > 0 && (p[0] <= all[i-1][0] || p[1] <= all[i-1][1]))) ||
      config.curve[0][0] !== 0 || config.curve.at(-1)[0] !== 100 ||
      ![config.batteries, config.series, config.parallel].every(Number.isInteger) ||
      config.batteries !== config.series * config.parallel ||
      config.critical > config.reserve || config.reserve > config.low ||
      config.fullV <= config.floatV || config.fullV > config.absorptionV) invalid();
  return config;
}

export function voltageSoc(voltage, curve = DEFAULT_SOC.curve) {
  if (!finite(voltage)) return null;
  const index = curve.findIndex(([, v]) => voltage <= v);
  if (index < 0) return 100;
  if (index === 0) return 0;
  const [a, va] = curve[index-1];
  const [b, vb] = curve[index];
  return clamp(a + (b-a) * (voltage-va) / (vb-va), 0, 100);
}

export function socLevel(soc) {
  if (!finite(soc)) return 'unknown';
  return soc >= 90 ? 'very-high' : soc >= 70 ? 'high' : soc >= 40 ? 'medium'
    : soc >= 20 ? 'low' : soc >= 10 ? 'very-low' : 'critical';
}

function floatCycle(previous, point, continuous, ahIn, ahOut, config) {
  const old = previous?.cycle || {};
  const valid = continuous && point.current != null && point.voltage != null;
  const inBand = point.voltage != null && Math.abs(point.voltage-config.floatV) <= config.floatToleranceV + 1e-9;
  const netDischarge = point.current != null && point.current < -config.restA && !inBand;
  const rearmAh = netDischarge && valid ? (old.rearmAh || 0)+ahOut : 0;
  const locked = old.locked === true && rearmAh < 2;
  const activeCharge = valid && point.current > 0;
  const chargeAh = !locked && activeCharge ? (old.chargeAh || 0)+ahIn : 0;
  const bulk = activeCharge && !locked && (old.bulk === true || point.current > config.taperA);
  const high = activeCharge && !locked && (old.high === true || point.voltage >= config.fullV);
  const chargerConfirmed = point.stage === 'float';
  const gridHeadroom = point.grid && point.gridW != null && point.load != null && point.gridW >= point.load+120;
  const powerAvailable = gridHeadroom || (point.pv != null && point.load != null &&
    point.pv >= point.load + 120 && (previous?.pv == null || point.pv >= previous.pv - Math.max(150,previous.pv*.25)));
  const knownOtherStage = point.stage != null && !chargerConfirmed;
  const priorCharge = bulk && chargeAh >= 2;
  const evidence = chargerConfirmed || (!knownOtherStage && high && powerAvailable);
  const pending = [];
  if (!valid) pending.push('telemetry');
  if (!inBand) pending.push('voltage');
  if (!(point.current >= 0 && point.current <= config.taperA) || point.current == null) pending.push('current');
  if (!priorCharge) pending.push('prior-charge');
  if (!evidence) pending.push('charger-evidence');
  if (locked) pending.push('new-cycle');
  // Some inverters report exactly zero net current in float. Preserve the
  // accumulated evidence on valid residual samples that follow bulk charge.
  const residual = valid && point.current === 0 && inBand && !locked;
  const keepPrior = residual && old.bulk && old.chargeAh >= 2;
  if (keepPrior) pending.splice(pending.indexOf('prior-charge'),1);
  if (keepPrior && !knownOtherStage && old.high && powerAvailable) {
    const i = pending.indexOf('charger-evidence');
    if (i >= 0) pending.splice(i,1);
  }
  const since = pending.length === 0 ? old.since ?? point.time : null;
  const minutes = since == null ? 0 : (point.time-since)/minute;
  const synchronized = since != null && minutes >= config.fullMinutes;
  return {
    locked: locked || synchronized, rearmAh, chargeAh: keepPrior ? old.chargeAh : chargeAh,
    bulk: keepPrior ? old.bulk : bulk, high: keepPrior ? old.high : high,
    since, synchronized, minutes: locked && valid && inBand && point.current >= 0 && point.current <= config.taperA ? old.minutes || 0 : minutes,
    phase: synchronized ? 'synchronized' : locked && valid && inBand && point.current >= 0 && point.current <= config.taperA ? 'float-confirmed'
      : since != null ? 'float-pending' : !valid ? 'insufficient' : point.current < -config.restA ? 'discharging'
      : priorCharge && point.current <= config.taperA ? 'near-full' : point.current > .05 ? 'charging'
      : point.resting ? 'rest' : 'insufficient',
    missing: pending, evidence: chargerConfirmed ? 'charger-stage' : evidence || (keepPrior && old.high && powerAvailable) ? 'electrical' : null
  };
}

function resistanceEstimate(previous, point) {
  const history = previous?.resistanceSamples || [];
  const seconds = (point.time - (previous?.time ?? point.time))/1000;
  const sameSource = previous?.source === point.source;
  if (!sameSource || seconds < 1 || seconds > 10 ||
      ![previous.current, point.current, previous.voltage, point.voltage, previous.pv, point.pv, previous.load, point.load].every(finite) ||
      previous.current * point.current <= 0 || Math.abs(point.pv-previous.pv) > 80 || Math.abs(point.load-previous.load) > 150 ||
      point.stage !== previous.stage || ['bulk','float','absorption'].includes(point.stage)) return history;
  const deltaI = point.current-previous.current;
  const deltaV = point.voltage-previous.voltage;
  const ohm = deltaV/deltaI;
  if (Math.abs(deltaI) < 8 || Math.abs(deltaI) > 40 || Math.abs(deltaV) > .3 || ohm < .001 || ohm > .02) return history;
  return [...history.slice(-29), { at: point.time, ohm }];
}

function resistanceSummary(history = []) {
  const median = (values) => [...values].sort((a,b) => a-b)[Math.floor(values.length/2)];
  const estimated = history.length ? median(history.map((p) => p.ohm)) : null;
  const deviation = estimated == null ? null : median(history.map((p) => Math.abs(p.ohm-estimated)));
  const confidence = history.length >= 9 && deviation <= estimated*.25 ? 'high' : history.length >= 5 ? 'medium' : history.length ? 'low' : 'insufficient';
  return { estimated, confidence, samples: history.length };
}

export function nextSoc(previous, canonical, source, config = DEFAULT_SOC, now = Date.now()) {
  const b = canonical?.battery;
  const time = Date.parse(canonical?.time?.sampled_at_utc);
  if (!b || canonical.time?.timestamp_valid === false || !Number.isFinite(time) || time > now + minute || time < now - 30 * minute ||
      (previous?.time != null && (time <= previous.time || Math.floor(time / minute) === Math.floor(previous.time / minute) ||
        (source !== previous.source && time-previous.time < minute)))) return null;
  const voltage = finite(b.voltage) && b.voltage >= 18 && b.voltage <= 33 ? b.voltage : null;
  let current = finite(b.current) ? -b.current : finite(b.power) && voltage ? -b.power / voltage : null;
  if (current != null && Math.abs(current) > 400) current = null;
  if (voltage == null && current == null) return null;
  const power = voltage != null && current != null ? voltage * current : null;
  const elapsed = previous?.time != null ? (time - previous.time) / minute : 0;
  const continuous = elapsed > 0 && elapsed <= config.maxGapMinutes;
  const integrate = continuous && previous.current != null && current != null;
  const ahIn = integrate ? positiveIntegral(previous.current, current, elapsed) : 0;
  const ahOut = integrate ? positiveIntegral(-previous.current, -current, elapsed) : 0;
  const sameDay = previous?.time != null && dayKey(previous.time) === dayKey(time);
  const dailyFraction = continuous && !sameDay ? minutesSinceMidnight(time) / elapsed : 1;
  const energyIn = integrate && previous.power != null && power != null ? positiveIntegral(previous.power, power, elapsed) : 0;
  const energyOut = integrate && previous.power != null && power != null ? positiveIntegral(-previous.power, -power, elapsed) : 0;
  const samples = (continuous ? previous.samples || [] : []).filter((s) => s.time >= time - 60 * minute);
  samples.push({ time, voltage, power });
  const voltages = samples.filter((s) => s.voltage != null && s.time >= time-config.averageMinutes*minute);
  const average = voltages.length ? voltages.reduce((sum, s) => sum+s.voltage, 0)/voltages.length : null;
  const estimated = voltageSoc(average, config.curve);
  const stage = canonical.inverter?.charger_stage ?? null;
  const resting = current != null && Math.abs(current) < config.restA && voltage != null &&
    voltage < config.floatV-config.floatToleranceV && !['bulk','absorption','float','finishing'].includes(stage);
  const restSince = resting ? (continuous ? previous.restSince ?? time : time) : null;
  const restMinutes = restSince == null ? 0 : (time-restSince)/minute;
  const point = { time, current, voltage, power, stage, source, resting: restMinutes >= config.restMinutes,
    pv: canonical.pv?.total_power ?? null, load: canonical.load?.active_power ?? null,
    grid: canonical.grid?.active === true, gridW: canonical.grid?.power ?? null };
  const cycle = floatCycle(previous, point, continuous, ahIn, ahOut, config);
  const resistanceSamples = resistanceEstimate(previous, point);
  const resistance = resistanceSummary(resistanceSamples);
  const ohm = resistance.confidence === 'high' ? resistance.estimated : config.resistanceOhm;
  const compensatedV = voltage != null && current != null ? voltage-current*ohm : null;
  const compensatedSoc = voltageSoc(compensatedV, config.curve);
  let calibration = previous?.calibration ?? null;
  let restCorrection = previous?.restCorrection ?? null;
  let calibrationEvent = null;
  let unobserved = previous?.unobserved === true || (previous?.time != null && !integrate);
  let soc = previous?.soc ?? (estimated == null ? null : Math.min(99, estimated));
  let method = previous?.soc == null ? 'voltage-initial' : integrate ? 'coulomb' : 'held';
  if (soc != null && integrate) {
    const ceiling = previous?.calibration && previous?.cycle?.locked ? 100 : Math.max(99.4, previous?.soc || 0);
    soc = clamp(soc+(ahIn*config.efficiency-ahOut)/config.effectiveAh*100, 0, ceiling);
  }
  if (soc != null && estimated != null && (restMinutes >= config.restMinutes || (current == null && !['bulk','absorption','float','finishing'].includes(stage)))) {
    const compensated = current != null && config.compensatedCorrection && resistance.confidence === 'high' && compensatedSoc != null;
    const target = compensated ? compensatedSoc : current == null ? voltageSoc(voltage, config.curve) : estimated;
    const adjustment = (continuous ? elapsed : 0)/(target >= 30 && target <= 80 && current != null ? 60 : 15);
    if (target != null) soc = clamp(soc + clamp(Math.min(99.4, target)-soc, -adjustment, adjustment), 0, Math.max(99.4,soc));
    method = current == null ? 'voltage-only' : 'rest-voltage';
    if (method === 'rest-voltage') {
      restCorrection = new Date(time).toISOString();
      if (previous?.method !== method) calibrationEvent = 'rest-voltage';
      unobserved = false;
    }
  }
  let synchronization = previous?.synchronization ?? null;
  if (cycle.synchronized) {
    soc = 100;
    method = 'full';
    calibration = new Date(time).toISOString();
    calibrationEvent = 'full';
    synchronization = { at: calibration, voltage, current, power, stage, evidence: cycle.evidence,
      pv: point.pv, load: point.load, grid: point.grid, floatMinutes: cycle.minutes, chargeAh: cycle.chargeAh };
    unobserved = false;
  }
  return { ...point, soc, average, estimated, compensatedV, compensatedSoc, resistance, resistanceSamples,
    samples, restSince, restMinutes, cycle, synchronization, synchronizationCount: (previous?.synchronizationCount || 0)+Number(cycle.synchronized),
    calibration, restCorrection, calibrationEvent, unobserved, source, method, inverterSoc: finite(b.soc) && b.soc >= 0 && b.soc <= 100 ? b.soc : null,
    confidence: soc == null ? 'insufficient' : method === 'full' ? 'high'
      : !continuous || current == null || unobserved || (!calibration && !restCorrection) ? 'low' : 'medium',
    state: current == null ? 'unknown' : resting && restMinutes >= config.restMinutes ? 'rest' : current > .05 ? 'charging' : current < -.05 ? 'discharging' : 'unknown',
    ahIn: cycle.synchronized ? 0 : (previous?.ahIn || 0)+ahIn, ahOut: cycle.synchronized ? 0 : (previous?.ahOut || 0)+ahOut,
    cycleInWh: cycle.synchronized ? 0 : (previous?.cycleInWh || 0)+energyIn,
    cycleOutWh: cycle.synchronized ? 0 : (previous?.cycleOutWh || 0)+energyOut,
    todayInWh: (sameDay ? previous.todayInWh : 0)+energyIn*clamp(dailyFraction,0,1),
    todayOutWh: (sameDay ? previous.todayOutWh : 0)+energyOut*clamp(dailyFraction,0,1) };
}

function positiveIntegral(a, b, minutes) {
  if (a <= 0 && b <= 0) return 0;
  if (a >= 0 && b >= 0) return (a+b)*minutes/120;
  const positive = Math.max(a,b);
  return positive*positive/Math.abs(a-b)*minutes/120;
}

function minutesSinceMidnight(time) {
  const [hour, min, sec] = new Date(time).toLocaleTimeString('en-GB', { timeZone: 'America/Santiago', hourCycle: 'h23' }).split(':').map(Number);
  return hour*60+min+sec/60;
}

export function socTelemetry(state, config = DEFAULT_SOC, now = Date.now()) {
  const soc = state?.soc ?? null;
  const stale = state?.time == null || now-state.time > config.maxGapMinutes*minute;
  const available = soc == null ? null : Math.max(0, soc-config.reserve)/100*config.effectiveAh*config.nominalV;
  const autonomy = (power) => stale || available == null || !(power < -30) ? null : Math.round(available/-power*60);
  const averagePower = (minutes) => {
    const cutoff = state?.time-minutes*minute;
    const points = (state?.samples || []).filter((s) => s.time >= cutoff);
    if (points.length < 2 || points.at(-1).time-points[0].time < minutes*minute/2) return null;
    let wh = 0;
    let duration = 0;
    for (let i=1;i<points.length;i++) {
      const a=points[i-1], b=points[i], interval=b.time-a.time;
      if (a.power == null || b.power == null || interval > config.maxGapMinutes*minute) continue;
      wh+=(Math.max(0,-a.power)+Math.max(0,-b.power))*interval/2;
      duration+=interval;
    }
    return duration >= minutes*minute/2 ? -wh/duration : null;
  };
  const warning = (soc != null && soc < 30) || (state?.estimated != null && state.estimated < 30);
  const level = socLevel(soc);
  return {
    batterySoc: soc, batterySocCalculated: soc, batterySocVoltage: state?.estimated ?? null,
    batterySocCompensated: state?.compensatedSoc ?? null, batteryVoltageCompensated: state?.compensatedV ?? null,
    batteryVoltageCompensation: state?.compensatedV == null ? null : state.compensatedV-state.voltage,
    batteryResistanceOhm: config.resistanceOhm, batteryResistanceEstimatedOhm: state?.resistance?.estimated ?? null,
    batteryResistanceSamples: state?.resistance?.samples ?? 0, batteryResistanceConfidence: state?.resistance?.confidence ?? 'insufficient',
    batteryFloatState: stale ? 'insufficient' : state?.cycle?.phase ?? 'insufficient',
    batteryFloatMinutes: stale ? 0 : state?.cycle?.minutes ?? 0,
    batteryFloatProgress: stale ? 0 : clamp((state?.cycle?.minutes || 0)/config.fullMinutes*100,0,100),
    batteryFloatMissing: stale ? ['telemetry'] : state?.cycle?.missing ?? ['prior-charge'],
    batterySocLastSynchronization: state?.synchronization ?? null,
    batterySocSynchronizationAgeMinutes: state?.synchronization ? Math.max(0,Math.floor((now-Date.parse(state.synchronization.at))/minute)) : null,
    batterySocSynchronizationCount: state?.synchronizationCount ?? 0,
    batterySocPendingSynchronization: !state?.synchronization,
    batteryCycleChargeWh: state?.cycleInWh ?? null, batteryCycleDischargeWh: state?.cycleOutWh ?? null,
    batterySocMethod: state?.method ?? 'unavailable', batterySocConfidence: stale ? (soc == null ? 'insufficient' : 'low') : state.confidence,
    batterySocLevel: level, batterySocWarning: warning,
    batterySocColor: level === 'critical' ? 'dark-red' : warning ? 'red'
      : ({ 'very-high': 'green', high: 'green', medium: 'yellow', low: 'orange', 'very-low': 'red' })[level] || null,
    batteryLow: soc != null && soc <= config.low, batteryCritical: soc != null && soc <= config.critical,
    batteryState: stale ? 'unknown' : state.state, batteryDataStale: stale,
    batterySocLastUpdate: state?.time == null ? null : new Date(state.time).toISOString(),
    batterySocLastCalibration: state?.calibration ?? null, batterySocRestCorrection: state?.restCorrection ?? null,
    batterySocCalibrationAgeMinutes: state?.calibration ? Math.max(0, Math.floor((now-Date.parse(state.calibration))/minute)) : null,
    batterySocPendingCalibration: !state?.calibration, batterySocSource: state?.source ?? null,
    batteryVoltage: state?.voltage ?? null, batteryVoltageAverage: state?.average ?? null,
    batteryCurrent: state?.current == null ? null : -state.current, batteryPower: state?.power == null ? null : -state.power,
    batteryCapacityAh: config.nominalAh, batteryEffectiveCapacityAh: config.effectiveAh, batteryCapacityWh: config.nominalWh,
    batteryRemainingAh: soc == null ? null : soc/100*config.effectiveAh,
    batteryRemainingWh: soc == null ? null : soc/100*config.effectiveAh*config.nominalV,
    batteryAvailableWh: available, batteryAutonomyMinutes: autonomy(state?.power),
    batteryAutonomy15Minutes: autonomy(averagePower(15)), batteryAutonomy60Minutes: autonomy(averagePower(60)),
    batteryTodayChargeWh: state?.time != null && dayKey(state.time) === dayKey(now) ? state.todayInWh : null,
    batteryTodayDischargeWh: state?.time != null && dayKey(state.time) === dayKey(now) ? state.todayOutWh : null,
    batteryChargeAh: state?.ahIn ?? null, batteryDischargeAh: state?.ahOut ?? null,
    batteryRestMinutes: state?.restMinutes ?? null, batterySocVersion: SOC_VERSION
  };
}
