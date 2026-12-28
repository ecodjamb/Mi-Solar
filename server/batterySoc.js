export const SOC_VERSION = '3.5.0';
const legacyCurve = [[0,23],[5,23.8],[10,24.7],[15,25.15],[20,25.6],[30,25.85],[40,26],[50,26.1],[60,26.2],[70,26.35],[80,26.5],[90,26.7],[95,26.9],[100,27.2]];
export const DEFAULT_SOC = Object.freeze({
  batteries: 6, series: 2, parallel: 3, individualAh: 150,
  nominalAh: 450, effectiveAh: 450, nominalV: 25.6, nominalWh: 11520,
  floatV: 27.4, absorptionV: 28.8, fullV: 28.6, taperA: 9, fullMinutes: 30,
  floatToleranceV: .05, resistanceOhm: .005, compensatedCorrection: false,
  restA: 4.5, restMinutes: 60, averageMinutes: 5, efficiency: .99, energyChargeEfficiency: .95,
  low: 25, reserve: 20, critical: 10, maxGapMinutes: 16, gapFallbackW: 200,
  curve: [[0,20],[5,23],[10,24.1],[15,24.9],[20,25.65],[30,25.85],[40,26],[50,26.1],[60,26.2],[70,26.35],[80,26.55],[90,26.7],[95,26.8],[100,27.2]]
});

export const SOC_LIMITS = {
  batteries: [1,100], series: [1,20], parallel: [1,20], individualAh: [1,5000],
  nominalAh: [1,50000], effectiveAh: [1,50000], nominalV: [20,32], nominalWh: [20,1600000],
  floatV: [20,32], absorptionV: [20,32], fullV: [20,32], taperA: [.1,100],
  fullMinutes: [1,120], floatToleranceV: [.02,.4], resistanceOhm: [.0001,.03], restA: [.01,20], restMinutes: [5,720], averageMinutes: [1,60],
  efficiency: [.5,1], energyChargeEfficiency: [.5,1], low: [0,100], reserve: [0,100], critical: [0,100], maxGapMinutes: [1,60], gapFallbackW: [1,4000]
};

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
const minute = 60_000;
const dayKey = (time) => new Date(time).toLocaleDateString('en-CA', { timeZone: 'America/Santiago' });

export function upgradeSocSettings(settings, version) {
  const upgraded = { ...DEFAULT_SOC, ...settings };
  if (!version || /^(?:1\.|2\.0(?:\.|$))/.test(version)) {
    if (JSON.stringify(upgraded.curve) === JSON.stringify(legacyCurve)) upgraded.curve = DEFAULT_SOC.curve;
    if (upgraded.fullMinutes === 15) upgraded.fullMinutes = 30;
    if (upgraded.floatToleranceV === .15) upgraded.floatToleranceV = DEFAULT_SOC.floatToleranceV;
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

export const FLOAT_TAIL_A = 0;
const FLOAT_RULE = 'float-tail';

function floatVoltage(voltage, config) {
  return finite(voltage) && Math.abs(voltage-config.floatV) <= config.floatToleranceV + 1e-9;
}

export function hasFloatReference(state, config = DEFAULT_SOC) {
  const reference = state?.synchronization;
  return Boolean(reference && reference.current === FLOAT_TAIL_A &&
    (reference.evidence === FLOAT_RULE || floatVoltage(reference.voltage, config)));
}

function floatCycle(previous, point, continuous, config) {
  const old = previous?.cycle || {};
  const valid = point.currentSource === 'measured' && finite(point.voltage);
  const inBand = floatVoltage(point.voltage, config);
  const tail = valid && point.current === FLOAT_TAIL_A;
  const anchored = hasFloatReference(previous, config);
  const discharging = point.current < 0 || point.power < 0;
  const discharged = anchored && (discharging || (old.discharged ?? (old.rule === FLOAT_RULE && old.locked === false)));
  const charging = point.current > 0 && point.power > 0;
  const chargingSamples = discharged && charging ? (continuous ? old.chargingSamples ?? 0 : 0) + 1 : 0;
  // A 0 A reading caused by a load turning off is not a new full-charge event.
  const observedFloatTransition = continuous && point.stage === 'float' && ['bulk','absorption'].includes(previous.stage) && previous.power > 0;
  const recharged = discharged && !discharging && (old.recharged === true || chargingSamples >= 2 || observedFloatTransition);
  const qualifies = inBand && tail && !discharging;
  // A new telemetry gap can hide the whole charge. Only the first two
  // consecutive readings after the gap may establish this alternative anchor.
  const recoveryConfirmed = anchored && qualifies && continuous &&
    old.recoveryCandidate === true && point.source === previous.source;
  const recoveryCandidate = anchored && qualifies && !continuous && !recharged;
  const synchronized = qualifies && (!anchored || recharged || recoveryConfirmed);
  const confirmed = qualifies && anchored && !discharged && !recoveryCandidate && !synchronized;
  const since = synchronized ? point.time : confirmed ? (continuous ? old.since ?? point.time : point.time) : null;
  const missing = !valid ? ['telemetry'] : [...(!inBand ? ['voltage'] : []), ...(!tail ? ['current'] : [])];
  if (qualifies && discharged && !synchronized) missing.push('recharge-evidence');
  return {
    rule: FLOAT_RULE, locked: synchronized || (anchored && !discharged), since,
    discharged: synchronized ? false : discharged, chargingSamples: synchronized ? 0 : chargingSamples,
    recharged: synchronized ? false : recharged,
    recoveryCandidate: !synchronized && recoveryCandidate,
    recoveryConfirmed: synchronized && recoveryConfirmed,
    synchronized, minutes: since == null ? 0 : (point.time-since)/minute,
    phase: synchronized ? 'synchronized' : confirmed ? 'float-confirmed' : !valid ? 'insufficient'
      : point.current < -.05 ? 'discharging' : point.current > .05 ? 'charging' : point.resting ? 'rest' : 'insufficient',
    missing, evidence: qualifies ? FLOAT_RULE : null
  };
}

function soleBatterySupply(point) {
  return point.power <= 0 && finite(point.power) && finite(point.load) && point.load >= 0 &&
    point.grid === false && finite(point.pv) && Math.abs(point.pv) <= 5 &&
    -point.power >= point.load;
}

function accountEnergy(previous, point, continuous, elapsed, ahIn, ahOut, energyIn, energyOut) {
  const totals = previous?.accounting;
  const houseAvailable = continuous && [previous.load, point.load].every((load) => finite(load) && load >= 0);
  const house = houseAvailable ? (previous.load+point.load)*elapsed/120 : null;
  const attributable = house != null && soleBatterySupply(previous) && soleBatterySupply(point);
  const batteryHouse = attributable ? Math.min(house, energyOut) : null;
  const add = (key, amount) => amount == null ? totals?.[key] ?? null : (totals?.[key] ?? 0)+amount;
  return {
    since: totals?.since ?? (continuous ? previous.time : point.time),
    inAh: add('inAh', ahIn), outAh: add('outAh', ahOut),
    inWh: add('inWh', energyIn), outWh: add('outWh', energyOut),
    houseWh: add('houseWh', house),
    batteryHouseWh: add('batteryHouseWh', batteryHouse),
    inverterWh: add('inverterWh', batteryHouse == null ? null : energyOut-batteryHouse),
    unallocatedWh: add('unallocatedWh', attributable ? 0 : energyOut)
  };
}

function energyFloatAnchor(state, sample, config) {
  if (!sample) return false;
  if (sample.referenceCurrentA != null) return sample.referenceCurrentA === FLOAT_TAIL_A;
  // An old Wh cycle is kept only when its own starting sample can be verified.
  return hasFloatReference(state, config) && sample.startedAt === Date.parse(state.synchronization.at);
}

const GAP_MARGIN = 1.30;
const hour = 60 * minute;
const profileWindow = 7 * 24 * hour;
const localHour = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: 'America/Santiago' });
const nighttime = (time) => {
  const h = Number(localHour.format(time));
  return h >= 20 || h < 8;
};

function updateDischargeProfile(profile, point) {
  if (!(point.power < 0) || point.powerEstimated) return profile;
  const bucket = Math.floor(point.time/hour)*hour;
  const recent = profile.filter(([time]) => time >= bucket-profileWindow).slice(-47);
  const last = recent.at(-1);
  if (last?.[0] === bucket) recent[recent.length-1] = [bucket,last[1]-point.power,last[2]+1];
  else recent.push([bucket,-point.power,1]);
  return recent;
}

function lastPower(state) {
  if (finite(state?.power) && finite(state?.time)) return { time: state.time, power: state.power };
  return state?.energyComparison?.lastValidPower ?? null;
}

function estimateGap(start, end, profile, lastDischarge, config, closed) {
  const minutes = (end.time-start.time)/minute;
  let watts;
  if (closed && minutes <= 30 && start.power < 0 && end.power < 0) {
    watts = (-start.power-end.power)/2;
  } else {
    const both = end.time-start.time >= 8*hour || nighttime(start.time) !== nighttime(end.time);
    const candidates = profile.filter(([time]) => time >= end.time-profileWindow && (both || nighttime(time) === nighttime(end.time)))
      .map(([,sum,count]) => sum/count).sort((a,b) => a-b);
    const high = candidates.length >= 4 ? candidates[Math.ceil(candidates.length*.90)-1] : config.gapFallbackW ?? DEFAULT_SOC.gapFallbackW;
    const recentDischargeW = lastDischarge?.time >= end.time-profileWindow ? lastDischarge.watts : 0;
    watts = Math.max(0,-start.power,-(end.power ?? 0),recentDischargeW,high);
  }
  return { minutes, watts: watts*GAP_MARGIN, wh: watts*GAP_MARGIN*minutes/60 };
}

function compareEnergy(previous, point, config, cycle, elapsed, meteredEnergy, energyIn, energyOut, ahSocBeforeSync) {
  const capacityWh = config.nominalWh;
  const efficiency = config.energyChargeEfficiency;
  const old = previous?.energyComparison;
  const profile = old?.dischargeProfile ?? [];
  const prior = lastPower(previous);
  const tracking = old?.cycle?.capacityWh === capacityWh && old.cycle.efficiency === efficiency;
  let sample = tracking && energyFloatAnchor(previous, old.cycle, config) ? { ...old.cycle, referenceCurrentA: FLOAT_TAIL_A } : null;
  let completed = old?.completed ?? [];
  let completedCount = old?.completedCount ?? 0;
  if (sample) {
    // An unfinished outage is settled only on the next valid power reading.
    const gap = !meteredEnergy && prior && prior.time >= sample.startedAt && finite(point.power)
      ? estimateGap(prior, point, profile, old?.lastDischarge, config, true) : null;
    const chargedWh = energyIn * efficiency;
    // Respect the order of charge and discharge when power reverses in an interval.
    const remainingWh = previous.power > 0
      ? clamp(Math.min(capacityWh, sample.remainingWh + chargedWh)-energyOut, 0, capacityWh)
      : clamp(Math.max(0, sample.remainingWh-energyOut)+chargedWh, 0, capacityWh);
    sample = { ...sample, remainingWh: Math.max(0,remainingWh-(gap?.wh ?? 0)),
      enteredWh: sample.enteredWh+energyIn, deliveredWh: sample.deliveredWh+energyOut,
      observedMinutes: sample.observedMinutes+(meteredEnergy ? elapsed : 0),
      missingMinutes: sample.missingMinutes+(gap?.minutes ?? 0),
      gapEstimatedWh: (sample.gapEstimatedWh ?? 0)+(gap?.wh ?? 0),
      gapFilledMinutes: (sample.gapFilledMinutes ?? 0)+(gap?.minutes ?? 0),
      estimatedPowerMinutes: sample.estimatedPowerMinutes+(meteredEnergy && (previous.powerEstimated || point.powerEstimated) ? elapsed : 0) };
  }
  const inFloat = cycle.phase === 'synchronized' || cycle.phase === 'float-confirmed';
  if (inFloat && (!sample || cycle.synchronized)) {
    if (sample && (sample.deliveredWh > 0 || sample.gapEstimatedWh > 0)) {
      completed = [{ ...sample, endedAt: point.time, ahSocBeforeSync }, ...completed].slice(0, 8);
      completedCount++;
    }
    sample = { startedAt: point.time, referenceCurrentA: point.current, capacityWh, efficiency, remainingWh: capacityWh, enteredWh: 0, deliveredWh: 0,
      observedMinutes: 0, missingMinutes: 0, estimatedPowerMinutes: 0, gapEstimatedWh: 0, gapFilledMinutes: 0 };
  }
  return { cycle: sample, completed, completedCount, dischargeProfile: updateDischargeProfile(profile,point),
    lastValidPower: finite(point.power) ? { time: point.time, power: point.power } : prior,
    lastDischarge: point.power < 0 ? { time: point.time, watts: -point.power }
      : old?.lastDischarge?.time >= point.time-profileWindow ? old.lastDischarge : null };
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
  const reportedPower = finite(b.power) ? -b.power : null;
  const providerEstimatedCurrent = source === 'isolar' && canonical.quality?.derived?.includes('battery.current_when_missing') &&
    !finite(b.charge_current) && !finite(b.discharge_current);
  const measured = finite(b.current) && !providerEstimatedCurrent && Math.abs(b.current) <= 400 &&
    (b.current !== 0 || reportedPower == null || reportedPower === 0);
  // When the meter omits current, use independent DC power and nominal voltage;
  // fluctuating terminal voltage must not change the estimated Ah balance.
  const fallback = reportedPower == null || canonical.quality?.derived?.includes('battery.power=voltage×current')
    ? null : reportedPower / config.nominalV;
  const current = measured ? -b.current : finite(fallback) && Math.abs(fallback) <= 400 ? fallback : null;
  const currentSource = measured ? 'measured' : current == null ? null : 'power-nominal';
  if (voltage == null && current == null) return null;
  const power = current == null ? null
    : reportedPower != null && Math.sign(reportedPower) === Math.sign(current) ? reportedPower
      : voltage != null ? voltage * current : null;
  const elapsed = previous?.time != null ? (time - previous.time) / minute : 0;
  const continuous = elapsed > 0 && elapsed <= config.maxGapMinutes;
  const integrate = continuous && previous.current != null && current != null;
  const ahIn = integrate ? positiveIntegral(previous.current, current, elapsed) : 0;
  const ahOut = integrate ? positiveIntegral(-previous.current, -current, elapsed) : 0;
  const sameDay = previous?.time != null && dayKey(previous.time) === dayKey(time);
  const dailyFraction = continuous && !sameDay ? minutesSinceMidnight(time) / elapsed : 1;
  const meteredEnergy = continuous && finite(previous.power) && finite(power);
  const energyIn = meteredEnergy ? positiveIntegral(previous.power, power, elapsed) : 0;
  const energyOut = meteredEnergy ? positiveIntegral(-previous.power, -power, elapsed) : 0;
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
  const powerEstimated = power != null && (reportedPower !== power || canonical.quality?.derived?.includes('battery.power=voltage×current') === true);
  const point = { time, current, currentSource, voltage, power, powerEstimated, stage, source, resting: restMinutes >= config.restMinutes,
    pv: canonical.pv?.total_power ?? null, load: canonical.load?.active_power ?? null,
    grid: canonical.grid?.active ?? null, gridW: canonical.grid?.power ?? null };
  const cycle = floatCycle(previous, point, continuous, config);
  const accounting = accountEnergy(previous, point, continuous, elapsed, integrate ? ahIn : null, integrate ? ahOut : null,
    meteredEnergy ? energyIn : null, meteredEnergy ? energyOut : null);
  const resistanceSamples = resistanceEstimate(previous, point);
  const resistance = resistanceSummary(resistanceSamples);
  const ohm = resistance.confidence === 'high' ? resistance.estimated : config.resistanceOhm;
  const compensatedV = voltage != null && current != null ? voltage-current*ohm : null;
  const compensatedSoc = voltageSoc(compensatedV, config.curve);
  let calibration = previous?.calibration ?? null;
  const restCorrection = previous?.restCorrection ?? null;
  let calibrationEvent = null;
  let unobserved = previous?.unobserved === true || (previous?.time != null && !integrate);
  let soc = hasFloatReference(previous, config) ? previous.soc ?? null : null;
  let method = soc == null ? 'awaiting-float' : integrate ? 'coulomb' : 'held';
  if (soc != null && integrate) {
    soc = clamp(soc+(ahIn*config.efficiency-ahOut)/config.effectiveAh*100, 0, 100);
  }
  const energyComparison = compareEnergy(previous, point, config, cycle, elapsed, meteredEnergy, energyIn, energyOut, soc);
  let synchronization = previous?.synchronization ?? null;
  if (cycle.synchronized) {
    soc = 100;
    method = 'full';
    calibration = new Date(time).toISOString();
    calibrationEvent = 'full';
    synchronization = { at: calibration, voltage, current, power, stage, evidence: cycle.evidence,
      ...(cycle.recoveryConfirmed ? { reason: 'float-after-telemetry-gap' } : {}),
      pv: point.pv, load: point.load, grid: point.grid, floatMinutes: cycle.minutes };
    unobserved = false;
  }
  return { ...point, soc, average, estimated, compensatedV, compensatedSoc, resistance, resistanceSamples,
    samples, restSince, restMinutes, cycle, accounting, energyComparison, synchronization, synchronizationCount: (previous?.synchronizationCount || 0)+Number(cycle.synchronized),
    calibration, restCorrection, calibrationEvent, unobserved, source, method, inverterSoc: finite(b.soc) && b.soc >= 0 && b.soc <= 100 ? b.soc : null,
    confidence: soc == null ? 'insufficient' : method === 'full' ? 'high'
      : !continuous || currentSource !== 'measured' || unobserved ? 'low' : 'medium',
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

export function socTelemetry(state, config = DEFAULT_SOC, now = Date.now(), { historical = false } = {}) {
  const anchored = hasFloatReference(state, config);
  const soc = anchored || historical ? state?.soc ?? null : null;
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
  const warning = soc != null && soc < 30;
  const level = socLevel(soc);
  const totals = state?.accounting;
  const energy = energyComparisonTelemetry(state, config, now, { historical });
  return {
    batterySoc: soc, batterySocCalculated: soc, batterySocVoltage: state?.estimated ?? null,
    batteryDisplaySoc: energy.batteryEnergySoc ?? soc,
    batteryDisplaySocMethod: energy.batteryEnergySoc != null ? 'wh' : soc != null ? 'ah' : null,
    batteryDisplayEnergyAvailableWh: energy.batteryEnergyAvailableWh ?? available,
    batteryDisplayEnergyRemainingWh: energy.batteryEnergyRemainingWh ?? (soc == null ? null : soc/100*config.effectiveAh*config.nominalV),
    batteryDisplayEnergyIncomplete: energy.batteryEnergyMissingMinutes > 0,
    batteryDisplayGapEstimatedWh: energy.batteryEnergyGapEstimatedWh,
    batteryDisplayGapProvisional: energy.batteryEnergyGapProvisional,
    batteryFloatBaseAt: anchored && Number.isFinite(Date.parse(state.synchronization.at)) ? state.synchronization.at : null,
    batterySocCompensated: state?.compensatedSoc ?? null, batteryVoltageCompensated: state?.compensatedV ?? null,
    batteryVoltageCompensation: state?.compensatedV == null ? null : state.compensatedV-state.voltage,
    batteryResistanceOhm: config.resistanceOhm, batteryResistanceEstimatedOhm: state?.resistance?.estimated ?? null,
    batteryResistanceSamples: state?.resistance?.samples ?? 0, batteryResistanceConfidence: state?.resistance?.confidence ?? 'insufficient',
    batteryFloatState: stale || (!historical && !anchored && ['synchronized','float-confirmed'].includes(state?.cycle?.phase)) ? 'insufficient' : state?.cycle?.phase ?? 'insufficient',
    batteryFloatMinutes: stale ? 0 : state?.cycle?.minutes ?? 0,
    batteryFloatProgress: !stale && (historical || anchored) && ['synchronized','float-confirmed'].includes(state?.cycle?.phase) ? 100 : 0,
    batteryFloatMissing: stale ? ['telemetry'] : state?.cycle?.missing ?? ['telemetry'],
    batterySocLastSynchronization: state?.synchronization ?? null,
    batterySocSynchronizationAgeMinutes: state?.synchronization ? Math.max(0,Math.floor((now-Date.parse(state.synchronization.at))/minute)) : null,
    batterySocSynchronizationCount: state?.synchronizationCount ?? 0,
    batterySocPendingSynchronization: !anchored,
    batteryAccountingSince: totals?.since == null ? null : new Date(totals.since).toISOString(),
    batteryTotalChargeWh: totals?.inWh ?? null, batteryTotalDischargeWh: totals?.outWh ?? null,
    batteryTotalChargeAh: totals?.inAh ?? null, batteryTotalDischargeAh: totals?.outAh ?? null,
    batteryTotalHouseWh: totals?.houseWh ?? null,
    batteryTotalToHouseWh: totals?.batteryHouseWh ?? null,
    batteryTotalInverterLossWh: totals?.inverterWh ?? null,
    batteryTotalUnallocatedWh: totals?.unallocatedWh ?? null,
    batteryCycleChargeWh: state?.cycleInWh ?? null, batteryCycleDischargeWh: state?.cycleOutWh ?? null,
    batterySocMethod: !historical && !anchored && state ? 'awaiting-float' : state?.method ?? 'unavailable',
    batterySocConfidence: soc == null ? 'insufficient' : stale ? 'low' : state.confidence,
    batterySocLevel: level, batterySocWarning: warning,
    batterySocColor: level === 'critical' ? 'dark-red' : warning ? 'red'
      : ({ 'very-high': 'green', high: 'green', medium: 'yellow', low: 'orange', 'very-low': 'red' })[level] || null,
    batteryLow: soc != null && soc <= config.low, batteryCritical: soc != null && soc <= config.critical,
    batteryState: stale ? 'unknown' : state.state, batteryDataStale: stale,
    batterySocLastUpdate: state?.time == null ? null : new Date(state.time).toISOString(),
    batterySocLastCalibration: state?.calibration ?? null, batterySocRestCorrection: state?.restCorrection ?? null,
    batterySocCalibrationAgeMinutes: state?.calibration ? Math.max(0, Math.floor((now-Date.parse(state.calibration))/minute)) : null,
    batterySocPendingCalibration: !anchored, batterySocSource: state?.source ?? null,
    batteryVoltage: state?.voltage ?? null, batteryVoltageAverage: state?.average ?? null,
    batteryCurrent: state?.current == null ? null : -state.current, batteryPower: state?.power == null ? null : -state.power,
    batteryCurrentSource: state?.currentSource ?? null, batteryFloatMaxChargeA: FLOAT_TAIL_A,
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

export function energyComparisonTelemetry(state, config = DEFAULT_SOC, now = Date.now(), { historical = false } = {}) {
  const comparison = state?.energyComparison;
  const cycle = comparison?.cycle;
  const active = cycle?.capacityWh === config.nominalWh && cycle.efficiency === config.energyChargeEfficiency &&
    (historical || energyFloatAnchor(state, cycle, config)) ? cycle : null;
  const prior = lastPower(state);
  const open = !historical && active && prior && prior.time >= active.startedAt && now-prior.time > config.maxGapMinutes*minute
    ? estimateGap(prior,{ time: now },comparison.dischargeProfile ?? [],comparison.lastDischarge,config,false) : null;
  const remaining = active ? Math.max(0,active.remainingWh-(open?.wh ?? 0)) : null;
  const available = active ? Math.max(0,remaining-active.capacityWh*config.reserve/100) : null;
  const missing = active ? active.missingMinutes+(open?.minutes ?? 0) : null;
  const percent = active ? 100*remaining/active.capacityWh : null;
  const stale = state?.time == null || now-state.time > config.maxGapMinutes*minute;
  const ahSoc = hasFloatReference(state, config) ? state?.soc ?? null : null;
  return {
    batteryEnergySoc: percent,
    batteryEnergyDifferencePp: percent == null || ahSoc == null ? null : percent-ahSoc,
    batteryEnergyRemainingWh: remaining,
    batteryEnergyAvailableWh: available,
    batteryEnergyReferenceWh: config.nominalWh,
    batteryEnergyChargeEfficiency: config.energyChargeEfficiency,
    batteryEnergySince: active ? new Date(active.startedAt).toISOString() : null,
    batteryEnergyEnteredWh: active?.enteredWh ?? null,
    batteryEnergyDeliveredWh: active?.deliveredWh ?? null,
    batteryEnergyObservedMinutes: active?.observedMinutes ?? null,
    batteryEnergyMissingMinutes: missing,
    batteryEnergyGapEstimatedWh: active ? (active.gapEstimatedWh ?? 0)+(open?.wh ?? 0) : null,
    batteryEnergyGapFilledMinutes: active ? (active.gapFilledMinutes ?? 0)+(open?.minutes ?? 0) : null,
    batteryEnergyGapUnfilledMinutes: active ? Math.max(0,active.missingMinutes-(active.gapFilledMinutes ?? 0)) : null,
    batteryEnergyGapProvisional: Boolean(open),
    batteryEnergyGapAutonomyMinutes: open ? Math.floor(available/open.watts*60) : null,
    batteryEnergyEstimatedPowerMinutes: active?.estimatedPowerMinutes ?? null,
    batteryEnergyStatus: !active ? 'awaiting-float' : stale || open ? 'stale' : missing > 0 ? 'incomplete' : 'tracking',
    batteryEnergyCompletedCount: comparison?.completedCount ?? 0
  };
}
