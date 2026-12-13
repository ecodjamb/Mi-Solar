import assert from 'node:assert/strict';
import { DEFAULT_SOC, nextSoc, socLevel, socTelemetry, upgradeSocSettings, validateSocConfig, voltageSoc } from '../server/batterySoc.js';
import { batterySocSnapshot, configureBatterySoc, presentBatteryCanonical, presentSocRow, recordBatterySoc } from '../server/batterySocStore.js';
import { canonicalToLegacy, normalizeISolar } from '../server/canonicalTelemetry.js';
import { sanitizeMonitorRealtime } from '../server/publicMonitor.js';

const start = Date.parse('2026-12-13T15:00:00Z');
const sample = (minutes, voltage, chargeA, stage, extra = {}) => ({
  time: { sampled_at_utc: new Date(start + minutes*60_000).toISOString() },
  battery: { voltage, current: chargeA == null ? null : -chargeA, soc: 93, ...extra },
  inverter: { charger_stage: stage }
});
const step = (state, minutes, voltage, current, stage = null, source = 'isolar') =>
  nextSoc(state, sample(minutes,voltage,current,stage),source,DEFAULT_SOC,start+minutes*60_000);
const almost = (a,b) => assert.ok(Math.abs(a-b)<1e-8, `expected ${a} ≈ ${b}`);
assert.deepEqual(DEFAULT_SOC.curve.map(([soc,v]) => voltageSoc(v)), DEFAULT_SOC.curve.map(([soc]) => soc));
almost(voltageSoc(26.175), 57.5);
assert.equal(voltageSoc(30),100);
assert.equal(voltageSoc(19),0);
assert.deepEqual([0,10,20,40,70,90,100].map(socLevel), ['critical','very-low','low','medium','high','very-high','very-high']);
assert.throws(() => validateSocConfig({ effectiveAh: null }), /parámetros/);
assert.throws(() => validateSocConfig({ series: 3 }), /parámetros/);

const initial = step(null,0,26.1,45);
assert.equal(initial.soc, 50);
assert.equal(initial.calibration, null);
assert.equal(initial.inverterSoc, 93);
const charged = step(JSON.parse(JSON.stringify(initial)),10,27.4,45);
almost(charged.ahIn,7.5);
almost(charged.soc,51.65);
assert.equal(step(charged,10,27.4,45,null,'watchpower'),null);
assert.equal(step(charged,9,27.4,45),null);
const pump = step(charged,15,24,-45);
almost(pump.ahOut,.9375);
assert.ok(pump.soc > 50);
const gap = step(pump,70,26,-45);
assert.equal(gap.soc,pump.soc);
assert.equal(gap.todayInWh,pump.todayInWh);
assert.equal(socTelemetry(gap,DEFAULT_SOC,gap.time+60*60_000).batteryDataStale,true);
assert.equal(socTelemetry(gap,DEFAULT_SOC,gap.time+60*60_000).batteryAutonomyMinutes,null);
const dc = nextSoc(null,sample(0,26,null,null,{power:-260}), 'watchpower', DEFAULT_SOC, start);
assert.equal(dc.current,10);
assert.equal(nextSoc(null, {...sample(0,26,null),load:{active_power:2000}}, 'isolar', DEFAULT_SOC, start).current,null);
const malformed = normalizeISolar({ currentTime:'bad',batteryVoltage:26 });
assert.equal(nextSoc(null,malformed,'isolar'),null);

let resting = step(null,0,26.1,0);
for(let min=5;min<=60;min+=5) resting=step(resting,min,26.2,0);
assert.equal(resting.method,'rest-voltage');
assert.ok(resting.soc > 50 && resting.soc < 51);
let active = step(null,0,26.2,20);
let solarDrop = active;
let floating = active;
let indirect = active;
let obscured = active;
const powered = (state,min,v,amps,pv) => nextSoc(state, {
  ...sample(min,v,amps), pv:{total_power:pv}, load:{active_power:650}
},'isolar',DEFAULT_SOC,start+min*60_000);
for(let min=5;min<=60;min+=5) {
  const bulk = min <= 20;
  active = step(active,min,bulk ? 28.7 : 27.4,bulk ? 20 : 4,bulk ? 'absorption' : 'float');
  solarDrop = step(solarDrop,min,28.7,bulk ? 20 : 4,'absorption');
  floating = step(floating,min,27.4,4,'float');
  indirect = powered(indirect,min,bulk ? 28.7 : 27.4,bulk ? 20 : 4,1000);
  obscured = powered(obscured,min,bulk ? 28.7 : 27.4,bulk ? 20 : 4,bulk ? 1300 : 680);
  if(min === 25) assert.ok(active.soc<100,'Un único punto de flotación no sincroniza');
  if(min === 55) {
    assert.equal(active.method,'full');
    assert.equal(active.ahIn,0);
    assert.equal(active.cycleInWh,0);
    assert.ok(active.todayInWh>0);
  }
}
assert.equal(active.synchronizationCount,1);
assert.equal(active.cycle.phase,'float-confirmed');
assert.ok(solarDrop.soc<100);
assert.ok(floating.soc<100);
assert.ok(obscured.soc<100);
assert.equal(indirect.synchronizationCount,1);
assert.equal(indirect.synchronization.evidence,'electrical');
active = step(active,65,25.8,-26);
assert.ok(active.soc>99,'Una partida no hace que la caída de voltaje se convierta en pérdida de SOC');
assert.ok(active.compensatedV>active.voltage);
const recovered = step(active,70,26.55,-25);
assert.ok(recovered.soc<active.soc,'La recuperación de voltaje no aumenta el SOC bajo consumo permanente');
active = recovered;
for(let min=75;min<=140;min+=5) {
  const discharge = min<=85;
  const bulk = min<=105;
  active = step(active,min,discharge ? 26.4 : bulk ? 28.7 : 27.4,
    discharge ? -26 : bulk ? 30 : 0,discharge ? null : bulk ? 'absorption' : 'float');
}
assert.equal(active.synchronizationCount,2);
assert.equal(active.soc,100);
assert.equal(active.resistance.samples,0,'cinco minutos no resuelven los escalones de resistencia');
assert.equal(upgradeSocSettings({fullMinutes:15},'1.0.0').fullMinutes,30);
assert.equal(socTelemetry(step(null,0,25.7,0),DEFAULT_SOC,start).batterySocWarning,true);

// Simulate two server instances reading the same persisted revision and racing
// to append the same sample. The database primary key arbitrates the insert.
const env = { ...process.env };
const originalFetch = globalThis.fetch;
const ledger = [];
Object.assign(process.env, { SUPABASE_URL:'https://example.invalid', SUPABASE_PUBLISHABLE_KEY:'test', MISOLAR_DB_KEY:'test' });
globalThis.fetch = async (_url, opts) => {
  if (opts.method !== 'POST') return Response.json(ledger.length ? [structuredClone(ledger.at(-1))] : []);
  const row = JSON.parse(opts.body);
  if (ledger.some((p) => p.revision === row.revision)) return Response.json([]);
  ledger.push(row);
  return Response.json([row]);
};
try {
  const site = {id:3,device_sn:'96322507118828'};
  const raw = { ...sample(0,26.1,45), time:{sampled_at_utc:new Date(Date.now()-600_000).toISOString()} };
  await Promise.all([recordBatterySoc(site,raw,'isolar'),recordBatterySoc(site,raw,'watchpower')]);
  assert.equal(ledger.length,1);
  assert.equal((await batterySocSnapshot()).telemetry.batterySoc,50);
  await assert.rejects(() => configureBatterySoc({action:'manual',soc:22},'test'), /Confirma/);
  await configureBatterySoc({action:'manual',soc:22,confirm:true},'test');
  const canonical = await presentBatteryCanonical(site.id,raw);
  assert.equal(canonicalToLegacy(canonical).batteryCapacity,22);
  assert.equal(sanitizeMonitorRealtime(canonical).batteryCapacity,22);
  almost(sanitizeMonitorRealtime(canonical).batteryRemainingWh,2534.4);
  almost(sanitizeMonitorRealtime(canonical).batteryAvailableWh,230.4);
  assert.equal(sanitizeMonitorRealtime(canonical).batterySocColor,'red');
  assert.equal(Object.hasOwn(sanitizeMonitorRealtime(canonical),'batterySocInverter'),false);
  assert.equal(ledger[0].state.inverterSoc,93);
  assert.equal(raw.battery.soc,93);
  assert.equal((await presentBatteryCanonical(2,raw)),raw);
  await recordBatterySoc({id:2,device_sn:'96342509120972'},raw,'isolar');
  assert.equal(ledger.length,2);
  assert.equal(presentSocRow({batteryCapacity:93,soc:93},null).batteryCapacity,null);
  assert.equal(Object.hasOwn(presentSocRow({soc:93},null),'soc'),false);
} finally {
  globalThis.fetch = originalFetch;
  process.env = env;
}
console.log('Puerto Montt SOC engine, persistence and display contract: ok');
