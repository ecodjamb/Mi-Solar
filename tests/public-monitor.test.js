import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshestSavedSample, publicMonitorLiveSnapshot, sanitizeMonitorHistory, sanitizeMonitorRealtime } from '../server/publicMonitor.js';
import { isTelemetryFresh } from '../src/utils/telemetryFreshness.js';

const main=readFileSync(new URL('../src/main.tsx',import.meta.url),'utf8');
const monitorEntry=readFileSync(new URL('../src/monitor.tsx',import.meta.url),'utf8');
const monitorHtml=readFileSync(new URL('../monitor.html',import.meta.url),'utf8');
const vercel=readFileSync(new URL('../vercel.json',import.meta.url),'utf8');
const publicApp=readFileSync(new URL('../src/components/PublicMonitorApp.tsx',import.meta.url),'utf8');
const api=readFileSync(new URL('../api/index.js',import.meta.url),'utf8');
const publicServer=readFileSync(new URL('../server/publicMonitor.js',import.meta.url),'utf8');

assert.match(main,/window\.location\.pathname/);
assert.match(main,/Silk\\\//);
assert.match(main,/window\.location\.replace\(['"]\/monitor['"]\)/);
assert.match(main,/get\(['"]app['"]\)===['"]1['"]/);
assert.match(main,/===['"]\/monitor['"]/);
assert.match(main,/import\(['"]\.\/components\/PublicMonitorApp['"]\)/);
assert.match(main,/React\.lazy/);
assert.match(monitorEntry,/PublicMonitorApp/);
assert.doesNotMatch(monitorEntry,/\.\/App['"]/);
assert.match(monitorHtml,/src="\/src\/monitor\.tsx"/);
assert.match(vercel,/"source": "\/monitor"[\s\S]*?"destination": "\/monitor\.html"/);
assert.match(vercel,/"source": "\/monitor\/"[\s\S]*?"destination": "\/monitor\.html"/);
assert.match(publicApp,/fetch\(['"]\/api\/public\/monitor['"]/);
assert.match(publicApp,/credentials:['"]omit['"]/);
assert.match(publicApp,/HISTORY_REFRESH_INTERVAL_MS=300_000/);
assert.match(publicApp,/setInterval\(resume,HISTORY_REFRESH_INTERVAL_MS\)/);
assert.match(publicApp,/ISOLAR_CHECK_INTERVAL_MS=120_000/);
assert.match(publicApp,/setInterval\(tick,ISOLAR_CHECK_INTERVAL_MS\)/);
assert.match(publicApp,/espLive\.site\(profile\.key\)/);
assert.match(publicApp,/useEsp1Live\(source!=='misolar'\)/);
assert.match(publicApp,/source==='auto'&&!espSample/);
assert.match(api,/public\/monitor\/live[\s\S]*?s-maxage=4/);
assert.match(publicApp,/isTelemetryFresh\('isolar'/);
assert.doesNotMatch(publicApp,/fetchWeather/);
assert.doesNotMatch(publicApp,/peerSummary/);
assert.doesNotMatch(publicApp,/app-auth|loginApp|force-transmit|history-day|\/sync/);

const publicRouteIndex=api.indexOf("route === 'public/monitor'");
const sessionRouteIndex=api.indexOf("route === 'app-auth/session'");
assert.ok(publicRouteIndex>0&&publicRouteIndex<sessionRouteIndex,'la ruta pública debe resolverse antes del flujo de autenticación');
assert.match(api,/public, s-maxage=60, stale-while-revalidate=240/);
assert.match(publicServer,/latestCanonical/);
assert.match(publicServer,/providerHistorySeries/);
assert.match(publicServer,/storedForecastForDate/);
assert.doesNotMatch(publicServer,/monitorUtilityEconomics|last30SavingsClp/);
assert.doesNotMatch(publicServer,/forecastForDate\(|syncProvider|forceISolar|tumRequest|authenticate\(/);

const realtime=sanitizeMonitorRealtime({
  time:{sampled_at_utc:'2026-11-16T15:00:00.000Z'},
  pv:{mppt1_power:1200,mppt2_power:900},
  load:{active_power:650},grid:{power:0,active:false},
  battery:{power:-1200,soc:72},
  quality:{provider:'isolar'},
  password:'no-publicar',token:'no-publicar'
});
assert.equal(realtime.pvInputPower1,1200);
assert.equal(realtime.batteryCapacity,72);
assert.equal('canonical' in realtime,false);
assert.equal('password' in realtime,false);
assert.equal('token' in realtime,false);

const checkMonitor1Soc = (display, method, expected, stale = false) => {
  const result = sanitizeMonitorRealtime({ battery: { soc: 74 }, misolar_soc: {
    batterySoc: 74, batterySocCalculated: 74, batteryDisplaySoc: display, batteryDisplaySocMethod: method,
    batteryDataStale: stale
  } });
  for (const field of ['batteryCapacity','batterySoc','batterySocCalculated']) assert.equal(result[field],expected,field);
  assert.equal(result.batteryDataStale,stale);
};
checkMonitor1Soc(61.25,'wh',61.25);
checkMonitor1Soc(0,'wh',0);
checkMonitor1Soc(42,'wh',42,true); // retain the conservative value with its separate freshness flag
checkMonitor1Soc(74,'ah',null); // don't silently fall back to the earlier calculation
checkMonitor1Soc(null,'wh',null);

// Production regression: a newer WatchPower envelope had a valid timestamp but
// null telemetry, and legacy serialization turned those nulls into 0 W.
const now = new Date('2026-12-16T21:45:00Z');
const site = { id:2, providers:[{provider:'isolar',enabled:true},{provider:'watchpower',enabled:true}] };
const sample = (minutesAgo, pv, load, battery, timestampValid = true) => ({
  sampled_at:new Date(now.getTime()-minutesAgo*60_000).toISOString(),
  canonical:{ time:{timestamp_valid:timestampValid}, pv:{total_power:pv,mppt1_power:pv},
    load:{active_power:load}, battery:{power:battery}, quality:{energy_balance:{status:'coherent'}} }
});
const complete = sample(7,2759,2065,-479);
const partial = sample(2,null,null,null);
let historyCalls = 0;
const providerCalls = [];
const countHistory = async () => { historyCalls++; return []; };
let selected = await freshestSavedSample(site,now,{
  readLatest:async (_id,provider) => { providerCalls.push(provider); return provider === 'isolar' ? complete : partial; },
  readHistory:countHistory
});
assert.equal(selected.provider,'isolar');
assert.deepEqual(providerCalls,['isolar'],'WatchPower is ignored even with an old enabled account');
assert.equal(sanitizeMonitorRealtime(selected.sample.canonical).acOutputActivePowerTotal,2065);
assert.equal(sanitizeMonitorRealtime(selected.sample.canonical).batteryChargingPower,479);
const idle = sample(2,0,0,0);
selected = await freshestSavedSample(site,now,{
  readLatest:async () => idle,
  readHistory:countHistory
});
assert.equal(selected.sample,idle,'actual zero telemetry remains valid');
assert.equal(historyCalls,0,'do not query history when a recent candidate is valid');
const recovered = await freshestSavedSample(site,now,{
  readLatest:async (_id,provider) => provider === 'isolar' ? sample(-5,1000,800,0) : partial,
  readHistory:async (_id,provider,_start,_end,limit) => {
    assert.equal(limit,120);
    return provider === 'isolar' ? [complete,sample(1,2759,2065,-479,false)] : [partial];
  }
});
assert.equal(recovered.sample,complete,'recover last complete snapshot, preserve its original time');
assert.equal((await freshestSavedSample(site,now,{
  readLatest:async () => partial,
  readHistory:async () => [idle]
})).sample,idle,'recover a usable i.Solar sample when its newest row is incomplete');
assert.equal(await freshestSavedSample(site,now,{readLatest:async () => partial,readHistory:async () => []}),null);
const fastReads=[];
const fast=await publicMonitorLiveSnapshot(now,{
  catalog:async()=>[ {...site,siteKey:'site:2'}, {...site,id:3,siteKey:'site:3'}, {id:4,providers:[]} ],
  readLatest:async(id,provider,opts)=>{fastReads.push([id,provider,opts]);return id===2?idle:complete;},
  present:async(_id,value)=>({...value,password:'no-publicar'})
});
assert.equal(fast.refreshAfterSeconds,120);
assert.equal(fast.staleAfterSeconds,900);
assert.deepEqual(fastReads,[[2,'isolar',{latestOnly:true}],[3,'isolar',{latestOnly:true}]]);
assert.deepEqual(fast.sites.map(item=>[item.key,item.realtime.acOutputActivePowerTotal]),[['site:2',0],['site:3',2065]]);
assert.ok(fast.sites.every(item=>!('password' in item.realtime)&&!('history' in item)));
assert.ok(isTelemetryFresh('isolar',now.getTime()-899999,now.getTime()));
assert.ok(!isTelemetryFresh('isolar',now.getTime()-900000,now.getTime()));
assert.ok(!isTelemetryFresh('isolar',null,now.getTime()));
const expired=await publicMonitorLiveSnapshot(now,{
  catalog:async()=>[{...site,siteKey:'site:2'}],
  readLatest:async()=>sample(15,1500,750,0),
  present:async()=>{throw new Error('Do not decorate a stale reading');}
});
assert.equal(expired.sites[0].available,false);
assert.equal(expired.sites[0].stale,true);
assert.deepEqual(expired.sites[0].realtime,{});
assert.match(publicApp,/Todavía no hay una lectura completa respaldada/);

const history=sanitizeMonitorHistory({currentTime:'2026-11-16T15:00:00.000Z',pvInputPower1:1000,aggregateHours:1,secret:'no-publicar'});
assert.equal(history.pvInputPower1,1000);
assert.equal('secret' in history,false);

console.log('public monitor tests: ok');
