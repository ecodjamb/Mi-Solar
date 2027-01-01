import assert from 'node:assert/strict';
import { DEFAULT_SOC, energyComparisonTelemetry, nextSoc, socLevel, socTelemetry, upgradeSocSettings, validateSocConfig, voltageSoc } from '../server/batterySoc.js';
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
assert.throws(() => validateSocConfig({ energyChargeEfficiency: 1.01 }), /parámetros/);
assert.throws(() => validateSocConfig({ gapFallbackW: 0 }), /parámetros/);
assert.equal(upgradeSocSettings({},'3.3.0').gapFallbackW,200);
assert.equal(upgradeSocSettings({floatToleranceV:.15},'3.0.0').floatToleranceV,.15,'No resetear una tolerancia personalizada al activar la comparación');

const initial = step(null,0,26.1,45);
assert.equal(initial.soc, null);
assert.equal(initial.method, 'awaiting-float');
assert.equal(initial.calibration, null);
assert.equal(initial.inverterSoc, 93);
const midway = { ...initial, soc: 50, synchronization: { evidence:'float-tail', current:0, voltage:27.4, at:new Date(start-60_000).toISOString() } };
const charged = step(JSON.parse(JSON.stringify(midway)),10,27.4,45);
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
almost(dc.current,260/DEFAULT_SOC.nominalV);
assert.equal(dc.currentSource,'power-nominal');
const dcNoVoltage = nextSoc(null,sample(0,null,null,null,{power:-260}), 'watchpower', DEFAULT_SOC, start);
almost(dcNoVoltage.current, dc.current);
assert.equal(nextSoc(null, {...sample(0,26,null),load:{active_power:2000}}, 'isolar', DEFAULT_SOC, start).current,null);
const malformed = normalizeISolar({ currentTime:'bad',batteryVoltage:26 });
assert.equal(nextSoc(null,malformed,'isolar'),null);

let resting = step(null,0,26.1,0);
for(let min=5;min<=60;min+=5) resting=step(resting,min,26.2,0);
assert.equal(resting.method,'awaiting-float');
assert.equal(resting.soc,null);
assert.notEqual(resting.estimated,null, 'El voltaje se conserva solo para diagnóstico');
const legacyState = { ...initial, soc: 94.23, cycle: { locked: true } };
for (const amp of [0, -0]) {
  const full = step(legacyState, 5, 27.4, amp);
  assert.equal(full.soc, 100);
  assert.equal(full.method, 'full');
  assert.equal(full.synchronization.evidence, 'float-tail');
  assert.equal(full.synchronizationCount, 1);
  assert.equal(full.ahIn, 0);
  assert.equal(full.cycleOutWh, 0);
  assert.equal(socTelemetry(full, DEFAULT_SOC, full.time).batteryFloatProgress, 100);
}
assert.equal(step(null, 0, 27.4, 0).soc, 100, 'Una muestra nueva en regla basta, incluso sin historial');
assert.equal(nextSoc(legacyState,sample(5,27.4,0),'isolar',DEFAULT_SOC,start+40*60_000),null,'Una muestra vieja no reinicia el SOC');
for (const [volts, amps] of [[27.4,-.1],[27.4,.000001],[27.4,.5],[27.4,1],[27.4,1.01],[27.4,4],[27.3,0],[28.7,0],[27.4,null]]) {
  assert.equal(step(legacyState, 5, volts, amps, 'float').soc,null);
}
assert.equal(nextSoc(null,sample(0,27.4,null,null,{power:0}),'isolar',DEFAULT_SOC,start).soc,null,'La flotación requiere una lectura de corriente, no un 0 W redondeado');
const dcOut = nextSoc(legacyState, sample(5, 27.4, 0, null, {power:27.4}), 'isolar',DEFAULT_SOC,start+5*60_000);
almost(dcOut.current, -27.4/DEFAULT_SOC.nominalV);
assert.equal(dcOut.soc,null,'Si hay descarga DC, no sincronizar aunque el amperaje aparezca en cero');
let active = step(legacyState,5,27.4,0);
for (let min=10;min<=40;min+=5) active = step(active,min,27.4,0);
assert.equal(active.synchronizationCount,1);
assert.equal(active.cycle.phase,'float-confirmed');
assert.equal(active.soc,100);
active = step(active,45,25.8,-26);
assert.ok(active.soc>99,'Una partida no convierte la caída de voltaje en pérdida ficticia de SOC');
assert.ok(active.compensatedV>active.voltage);
const recovered = nextSoc(active, {...sample(50,26,-26),load:{active_power:5000}},'isolar',DEFAULT_SOC,start+50*60_000);
almost(recovered.soc, active.soc - (26*5/60)/450*100);
almost(recovered.cycleOutWh-active.cycleOutWh, (25.8+26)/2*26*5/60);
assert.ok(recovered.soc<active.soc,'El consumo AC no se resta por segunda vez');
active = step(recovered,55,27.4,0);
assert.equal(active.synchronizationCount,1,'Un 0 A tras una descarga no borra el débito');
assert.ok(active.soc<100);
active = step(active,60,27.4,1);
active = step(active,65,27.4,0);
assert.equal(active.synchronizationCount,1,'Una sola lectura positiva no prueba una recarga real');
active = step(active,70,27.4,20);
active = step(active,75,27.4,20);
active = step(active,80,27.4,0);
assert.equal(active.synchronizationCount,2);
assert.equal(active.soc,100);
active = step(active,85,26.4,-26);
for (let min=90;min<=155;min+=5) active = step(active,min,26.2,0);
assert.ok(active.soc>99, 'Tras sincronizar, el reposo no reemplaza el saldo medido por la curva');
assert.equal(upgradeSocSettings({fullMinutes:15},'1.0.0').fullMinutes,30);
const sag = step(midway,5,23,-5);
assert.ok(sag.estimated<30);
assert.equal(socTelemetry(sag,DEFAULT_SOC,sag.time).batterySocWarning,false,'La caída de voltaje no activa la alerta del SOC');

const withLoad = (state,min,v,amps,load,pv=0,grid=false) => nextSoc(state, {
  ...sample(min,v,amps), pv:{total_power:pv}, grid:{active:grid}, load:{active_power:load}
},'isolar',DEFAULT_SOC,start+min*60_000);
let counted = withLoad(null,0,27.4,0,20,100);
counted = withLoad(counted,5,25,-20,400);
const alone = withLoad(JSON.parse(JSON.stringify(counted)),10,25,-20,400);
almost(alone.accounting.inverterWh, 100*5/60);
almost(alone.accounting.batteryHouseWh, 400*5/60);
almost(alone.accounting.houseWh, (20+400)*5/120+400*5/60);
almost(alone.accounting.outWh, alone.accounting.batteryHouseWh+alone.accounting.inverterWh+alone.accounting.unallocatedWh);
const mixed = withLoad(alone,15,25,-20,900,450,true);
almost(mixed.accounting.inverterWh,alone.accounting.inverterWh);
almost(mixed.accounting.unallocatedWh,alone.accounting.unallocatedWh+500*5/60);
almost(mixed.soc,alone.soc-20*5/60/450*100);
const noVoltage = withLoad(mixed,20,null,-20,900,450,true);
almost(noVoltage.soc,mixed.soc-20*5/60/450*100);
almost(noVoltage.accounting.outWh,mixed.accounting.outWh);
const recharging = withLoad(withLoad(noVoltage,25,27.4,20,40,100),30,27.4,20,40,100);
const resync = withLoad(recharging,35,27.4,0,40,100);
assert.equal(resync.soc,100);
assert.equal(resync.cycleOutWh,0);
assert.ok(resync.accounting.outWh>0,'La resincronización no borra el registro permanente');
assert.deepEqual(withLoad(resync,60,25,-20,400).accounting,resync.accounting,'Los huecos no se extrapolan');

const energyStep = (before,min,v,amps,w,settings=DEFAULT_SOC) =>
  nextSoc(before,sample(min,v,amps,null,w == null ? {} : {power:w}),'isolar',settings,start+min*60_000);
const oldFloat = { ...step(null,0,27.4,0), energyComparison: undefined };
const firstFloat = energyStep(oldFloat,5,27.4,0,0);
const e = (state,settings=DEFAULT_SOC,now=state.time) => energyComparisonTelemetry(state,settings,now);
assert.equal(e(initial).batteryEnergyStatus,'awaiting-float');
assert.equal(firstFloat.synchronizationCount,oldFloat.synchronizationCount,'Activar la comparación no reinicia el SOC en Ah');
almost(e(firstFloat).batteryEnergyRemainingWh,11520);
almost(e(firstFloat).batteryEnergyAvailableWh,9216);
const firstDrain = energyStep(firstFloat,10,25,-16,400);
almost(e(firstDrain).batteryEnergyRemainingWh,11520-400*5/120);
almost(firstDrain.soc,100-16*5/120/450*100);
assert.notEqual(e(firstDrain).batteryEnergyDifferencePp,0,'Con denominadores distintos, ambos métodos pueden diferir');
const hundredWh = energyStep(firstFloat,15,25,-48,1200);
const display = socTelemetry(hundredWh,DEFAULT_SOC,hundredWh.time);
almost(display.batteryDisplaySoc,100*(11520-100)/11520);
almost(display.batteryDisplayEnergyAvailableWh,9216-100);
assert.equal(display.batteryDisplaySocMethod,'wh');
assert.notEqual(display.batteryDisplaySoc,display.batterySoc,'Las integraciones por Ah conservan su contrato');
const turn = energyStep(firstDrain,15,25,8,-200);
almost(e(turn).batteryEnergyRemainingWh,e(firstDrain).batteryEnergyRemainingWh-400*400/600*5/120+200*200/600*5/120*.95);
const partial = energyStep(JSON.parse(JSON.stringify(turn)),20,25,8,-200);
almost(e(partial).batteryEnergyRemainingWh,e(turn).batteryEnergyRemainingWh+200*5/60*.95);
const capped = energyStep(firstFloat,10,25,8,-200);
const reverse = energyStep(capped,15,25,-16,400);
almost(e(reverse).batteryEnergyRemainingWh,11520-400*400/600*5/120,'Cargar a banco lleno no compensa una descarga que ocurre después');
const estimated = energyStep(firstDrain,15,25,-16,null);
assert.equal(e(estimated).batteryEnergyEstimatedPowerMinutes,5);
const energyGap = energyStep(partial,40,25,-16,400);
almost(e(energyGap).batteryEnergyRemainingWh,e(partial).batteryEnergyRemainingWh-400*1.30*20/60);
almost(e(energyGap).batteryEnergyGapEstimatedWh,400*1.30*20/60);
assert.equal(e(energyGap).batteryEnergyEnteredWh,e(partial).batteryEnergyEnteredWh,'Nunca acreditar recarga durante un corte');
assert.equal(e(energyGap).batteryEnergyDeliveredWh,e(partial).batteryEnergyDeliveredWh,'No registrar una descarga estimada como medida');
assert.equal(e(energyGap).batteryEnergyStatus,'incomplete');
assert.equal(e(energyGap).batteryEnergyMissingMinutes,20);
assert.equal(e(energyGap,DEFAULT_SOC,energyGap.time+20*60_000).batteryEnergyStatus,'stale');
const quietAfterLoad = energyStep(energyGap,45,27.4,0,0);
assert.ok(e(quietAfterLoad).batteryEnergyRemainingWh<e(energyGap).batteryEnergyRemainingWh);
assert.deepEqual(quietAfterLoad.cycle.missing,['recharge-evidence']);
assert.equal(socTelemetry(quietAfterLoad,DEFAULT_SOC,quietAfterLoad.time).batteryDisplayEnergyIncomplete,true);
const floatAt = oldFloat.synchronization.at;
assert.equal(socTelemetry(quietAfterLoad,DEFAULT_SOC,quietAfterLoad.time).batteryFloatBaseAt,floatAt);
assert.equal(sanitizeMonitorRealtime({ misolar_soc: socTelemetry(quietAfterLoad,DEFAULT_SOC,quietAfterLoad.time) }).batteryFloatBaseAt,floatAt);
const fullChargeEvidence = energyStep(energyStep(quietAfterLoad,50,27.4,30,-822),55,27.4,30,-822);
const cycleClosed = energyStep(fullChargeEvidence,60,27.4,0,0);
assert.equal(e(cycleClosed).batteryEnergyRemainingWh,11520);
assert.equal(e(cycleClosed).batteryEnergyCompletedCount,1);
assert.equal(cycleClosed.energyComparison.completed[0].missingMinutes,20);
assert.equal(socTelemetry(cycleClosed,DEFAULT_SOC,cycleClosed.time).batteryFloatBaseAt,new Date(cycleClosed.time).toISOString());

// Replay the shape of the 27 December outage: last discharge 106 W, then
// 18 h 45 min without samples, then consecutive 27.4 V / 0 A / 0 W readings.
const beforeOutage = energyStep(firstFloat,10,26.5,-4,106);
const firstRecovery = energyStep(beforeOutage,1135,27.4,0,0);
assert.equal(firstRecovery.synchronization.at, beforeOutage.synchronization.at);
assert.equal(firstRecovery.cycle.recoveryCandidate,true);
assert.ok(e(firstRecovery).batteryEnergyGapEstimatedWh > 0);
assert.ok(e(firstRecovery).batteryEnergySoc < 100);
assert.equal(energyStep(firstRecovery,1135,27.4,0,0),null,'Un duplicado no confirma la recuperación');
const secondRecovery = energyStep(JSON.parse(JSON.stringify(firstRecovery)),1140,27.4,0,0);
assert.equal(secondRecovery.synchronization.reason,'float-after-telemetry-gap');
assert.equal(secondRecovery.soc,100);
assert.equal(e(secondRecovery).batteryEnergySoc,100);
assert.equal(e(secondRecovery).batteryEnergyGapEstimatedWh,0);
assert.equal(secondRecovery.energyComparison.completed[0].gapEstimatedWh,e(firstRecovery).batteryEnergyGapEstimatedWh);
assert.equal(socTelemetry(secondRecovery,DEFAULT_SOC,secondRecovery.time).batteryFloatBaseAt,new Date(secondRecovery.time).toISOString());
const steadyRecovery = energyStep(secondRecovery,1145,27.4,0,0);
assert.equal(steadyRecovery.synchronizationCount,secondRecovery.synchronizationCount);
assert.ok(e(energyStep(steadyRecovery,1150,26.5,-4,106)).batteryEnergySoc < 100);
for (const [v,a,w] of [[27.4,1,-27],[27.4,0,20],[27.4,null,0],[27.3,0,0]]) {
  const interrupted = energyStep(firstRecovery,1140,v,a,w);
  assert.equal(interrupted.synchronizationCount,beforeOutage.synchronizationCount);
  assert.equal(energyStep(interrupted,1145,27.4,0,0).synchronizationCount,beforeOutage.synchronizationCount);
}
const secondGap = energyStep(firstRecovery,1160,27.4,0,0);
assert.equal(secondGap.synchronizationCount,beforeOutage.synchronizationCount);
assert.equal(secondGap.cycle.recoveryCandidate,true);
const gapEndsWithDischarge = energyStep(beforeOutage,1135,26.5,-4,106);
const quietAfterReturn = energyStep(energyStep(gapEndsWithDischarge,1140,27.4,0,0),1145,27.4,0,0);
assert.equal(quietAfterReturn.synchronizationCount,beforeOutage.synchronizationCount,'Si los datos vuelven en descarga, apagar una carga no acredita flotación');

const after27W = energyStep(firstFloat,10,25,-1.08,27);
const unknown = energyStep(after27W,20,25,null,null);
assert.equal(e(unknown).batteryEnergyGapEstimatedWh,0,'Una muestra sin potencia no cierra el hueco');
const during = e(unknown,DEFAULT_SOC,start+30*60_000);
assert.equal(during.batteryEnergyGapProvisional,true);
almost(during.batteryEnergyGapEstimatedWh,200*1.30*20/60);
assert.ok(during.batteryEnergyGapAutonomyMinutes > 0);
assert.equal(energyComparisonTelemetry(unknown,DEFAULT_SOC,start+30*60_000,{historical:true}).batteryEnergyGapEstimatedWh,0);
const after80W = energyStep(JSON.parse(JSON.stringify(unknown)),30,25,-3.2,80);
const shortGapWh = (27+80)/2*1.30*20/60;
almost(e(after80W).batteryEnergyGapEstimatedWh,shortGapWh);
almost(e(after80W).batteryEnergyRemainingWh,e(after27W).batteryEnergyRemainingWh-shortGapWh);
assert.equal(e(after80W).batteryEnergyMissingMinutes,20);
assert.equal(e(after80W).batteryEnergyGapFilledMinutes,20);
assert.equal(e(after80W).batteryEnergyGapProvisional,false);
assert.equal(energyStep(after80W,30,25,-3.2,80),null,'No contabilizar dos veces la misma muestra');
const steadyAfterGap = energyStep(after80W,35,25,-3.2,80);
almost(e(steadyAfterGap).batteryEnergyRemainingWh,e(after80W).batteryEnergyRemainingWh-80*5/60);
almost(e(steadyAfterGap).batteryEnergyGapEstimatedWh,shortGapWh);
const hourMs = 60*60_000;
const trained = { ...after27W, energyComparison: { ...after27W.energyComparison,
  dischargeProfile: [100,150,250,300].map((watts,i) => [start-(4-i)*hourMs,watts,1]) } };
const longGap = energyStep(trained,55,25,2,-50);
almost(e(longGap).batteryEnergyGapEstimatedWh,300*1.30*45/60);
assert.equal(e(longGap).batteryEnergyEnteredWh,e(trained).batteryEnergyEnteredWh);
assert.equal(e(longGap,DEFAULT_SOC,longGap.time+3*24*hourMs).batteryEnergyRemainingWh,0,'El saldo nunca baja de cero');
assert.equal(sanitizeMonitorRealtime({ battery: { soc: 88 } }).batteryFloatBaseAt,undefined,'No añadir flotación Mi Solar a El Arrayán');
const adjusted = {...DEFAULT_SOC,energyChargeEfficiency:.9};
assert.equal(e(partial,adjusted).batteryEnergySoc,null,'Cambiar el factor no reescribe el saldo anterior');
assert.equal(energyStep(partial,25,25,8,-200,adjusted).soc,energyStep(partial,25,25,8,-200).soc);
// An old 1 A reference is not a current anchor and cannot lock out a new 0 A sample.
const oldOneAmp = JSON.parse(JSON.stringify(firstFloat));
oldOneAmp.synchronization.current = 1;
delete oldOneAmp.energyComparison.cycle.referenceCurrentA;
assert.equal(socTelemetry(oldOneAmp,DEFAULT_SOC,oldOneAmp.time).batterySoc,null);
assert.equal(socTelemetry(oldOneAmp,DEFAULT_SOC,oldOneAmp.time,{historical:true}).batterySoc,100);
assert.equal(e(oldOneAmp).batteryEnergySoc,null);
assert.equal(energyComparisonTelemetry(oldOneAmp,DEFAULT_SOC,oldOneAmp.time,{historical:true}).batteryEnergySoc,100);
const oneAmpAgain = energyStep(oldOneAmp,10,27.4,1,-27.4);
assert.equal(oneAmpAgain.soc,null);
assert.equal(oneAmpAgain.synchronizationCount,oldOneAmp.synchronizationCount);
const newZero = energyStep(oneAmpAgain,15,27.4,0,0);
assert.equal(newZero.soc,100);
assert.equal(e(newZero).batteryEnergySoc,100);
assert.equal(newZero.synchronizationCount,oldOneAmp.synchronizationCount+1);
const oldZero = JSON.parse(JSON.stringify(cycleClosed));
delete oldZero.energyComparison.cycle.referenceCurrentA;
assert.equal(e(oldZero).batteryEnergySoc,100,'Conservar el ciclo anterior si su propia base a 0 A está documentada');
const stillFull = energyStep(newZero,20,27.4,1,-27.4);
assert.equal(e(stillFull).batteryEnergyRemainingWh,DEFAULT_SOC.nominalWh);
assert.equal(stillFull.soc,100);
assert.notEqual(stillFull.method,'full','Una entrada de 1 A no resincroniza aunque el saldo permanezca lleno');

// Simulate two server instances reading the same persisted revision and racing
// to append the same sample. The database primary key arbitrates the insert.
const env = { ...process.env };
const originalFetch = globalThis.fetch;
const ledger = [];
Object.assign(process.env, { SUPABASE_URL:'https://example.invalid', SUPABASE_PUBLISHABLE_KEY:'test', MISOLAR_DB_KEY:'test' });
globalThis.fetch = async (_url, opts) => {
  if(String(_url).includes('/rpc/misolar_pm_soc_isolar'))return Response.json(false);
  if(String(_url).includes('/pm_soc_v4_control')) {
    const old=ledger.at(-1);
    return Response.json(old?[{started_at:new Date(old.state.time).toISOString(),state:{
      at:old.state.time,grossWh:11520,anchorAt:old.state.time,fullConfirmedAt:old.state.time,lastObservedAt:old.state.time,source:'esp1',power:0,voltage:27.4,
      floatMs:600000,discharged:false,chargedAfterDischargeWh:0,syncCount:1,profile:{day:200,night:600},lastDischargeAt:null,lastDischargeW:0,
      inWh:0,outWh:0,estimatedWh:0,espMs:0,isoMs:0,gapMs:0,day:'2026-12-31',todayInWh:0,todayOutWh:0,todayEstimatedWh:0,totalInWh:0,totalOutWh:0
    }}]:[]);
  }
  if (opts.method !== 'POST') return Response.json(ledger.length ? [structuredClone(ledger.at(-1))] : []);
  const row = JSON.parse(opts.body);
  if (ledger.some((p) => p.revision === row.revision)) return Response.json([]);
  ledger.push(row);
  return Response.json([row]);
};
try {
  const site = {id:3,device_sn:'96322507118828'};
  const raw = { ...sample(0,27.4,0), time:{sampled_at_utc:new Date(Date.now()-60_000).toISOString()} };
  await Promise.all([recordBatterySoc(site,raw,'isolar'),recordBatterySoc(site,raw,'watchpower')]);
  assert.equal(ledger.length,1);
  assert.equal((await batterySocSnapshot()).telemetry.batterySoc,100);
  const comparison = await batterySocSnapshot(false,true);
  assert.equal(comparison.telemetry.batteryEnergySoc,100);
  assert.equal(comparison.telemetry.batteryEnergyAvailableWh,9216);
  assert.equal((await batterySocSnapshot()).telemetry.batterySocScale,'usable','El SOC útil es la referencia primaria en todas las rutas');
  await assert.rejects(() => configureBatterySoc({action:'manual',soc:22},'test'), /flotación/);
  await assert.rejects(() => configureBatterySoc({action:'rest'},'test'), /flotación/);
  const canonical = await presentBatteryCanonical(site.id,raw);
  assert.equal(canonicalToLegacy(canonical).batteryCapacity,100);
  assert.equal(sanitizeMonitorRealtime(canonical).batteryCapacity,100);
  almost(sanitizeMonitorRealtime(canonical).batteryRemainingWh,11520);
  almost(sanitizeMonitorRealtime(canonical).batteryAvailableWh,9216);
  assert.equal(sanitizeMonitorRealtime(canonical).batterySocColor,'green');
  assert.equal(Object.hasOwn(sanitizeMonitorRealtime(canonical),'batterySocInverter'),false);
  assert.equal(ledger[0].state.inverterSoc,93);
  assert.equal(raw.battery.soc,93);
  assert.equal((await presentBatteryCanonical(2,raw)),raw);
  await recordBatterySoc({id:2,device_sn:'96342509120972'},raw,'isolar');
  assert.equal(ledger.length,1);
  await assert.rejects(()=>configureBatterySoc({action:'settings',settings:{...DEFAULT_SOC, reserve:21}},'test'),/Base SOC útil fija/);
  assert.equal((await batterySocSnapshot()).telemetry.batterySoc,100);
  await configureBatterySoc({action:'settings',settings:{...DEFAULT_SOC,effectiveAh:420}},'test');
  assert.equal((await batterySocSnapshot()).telemetry.batterySoc,100);
  assert.equal(presentSocRow({batteryCapacity:93,soc:93},null).batteryCapacity,null);
  assert.equal(Object.hasOwn(presentSocRow({soc:93},null),'soc'),false);
} finally {
  globalThis.fetch = originalFetch;
  process.env = env;
}
console.log('Puerto Montt SOC engine, persistence and display contract: ok');
