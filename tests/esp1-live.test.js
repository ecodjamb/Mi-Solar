import assert from 'node:assert/strict';
import { esp1LiveFeed, esp1PublicConfig, liveEsp1Sample } from '../server/esp1Live.js';
const now=Date.parse('2026-12-29T21:30:00Z');
const row={
  installation:'arrayan',sampled_at:new Date(now-2000).toISOString(),device_id:'private-device',
  decoded:{outputActiveW:900,batteryVoltageV:53, batteryPercent:93,batteryDischargeA:2,gridVoltageV:227},
  frames:{QPIGS2:'04.3 349.5 01512 03.0 320.1 00983',QMOD:'B',QID:'private-serial'}
};
const a=liveEsp1Sample(row,'arrayan',now);
assert.equal(a.realtime.pvInputPower1+a.realtime.pvInputPower2,2495);
assert.equal(a.realtime.batteryCapacity,93);
assert.equal(a.realtime.batteryDischargingPower,106);
assert.equal(a.realtime.gridVoltage,227);
assert.ok(!Object.hasOwn(a.realtime,'gridPowerInputActiveTotal'));
assert.ok(!JSON.stringify(a).includes('private-'));
assert.equal(liveEsp1Sample(row,'puerto-montt',now),null);
assert.equal(liveEsp1Sample({...row,sampled_at:null},'arrayan',now),null);
assert.ok(liveEsp1Sample(row,'arrayan',now+12_999));
assert.equal(liveEsp1Sample(row,'arrayan',now+13_000),null);
assert.equal(liveEsp1Sample({...row,sampled_at:new Date(now+60_000).toISOString()},'arrayan',now),null);
const pm=liveEsp1Sample({...row,installation:'puerto-montt'},'puerto-montt',now);
assert.equal(pm.realtime.pvInputPower1,1512);
assert.equal(pm.realtime.pvInputPower2,undefined);
assert.equal(pm.realtime.batteryCapacity,undefined,'Puerto Montt nunca publica SOC Voltronic en esta ruta');
const idle=liveEsp1Sample({...row,frames:{QPIGS2:'0 0 0 0 0 0'}},'arrayan',now);
assert.equal(idle.realtime.pvInputPower2,0);
const paths=[];
const feed=await esp1LiveFeed(now,async path=>{paths.push(path);return [{installation:'arrayan',sampled_at:row.sampled_at,realtime:a.realtime}]});
assert.equal(feed.refreshAfterSeconds,5);
assert.equal(feed.staleAfterSeconds,15);
assert.equal(feed.sites['puerto-montt'],null);
assert.equal(feed.sites.arrayan.sampledAt,row.sampled_at);
assert.equal(paths.length,1);
assert.ok(paths[0].startsWith('esp1_live_latest?')&&paths[0].includes('limit=2'));
const url='https://test.supabase.co';
assert.equal(esp1PublicConfig({SUPABASE_URL:url,SUPABASE_PUBLISHABLE_KEY:'sb_secret_private'}).direct,false);
assert.equal(esp1PublicConfig({SUPABASE_URL:url,SUPABASE_SERVICE_ROLE_KEY:'sb_publishable_wrong_variable'}).direct,false);
assert.equal(esp1PublicConfig({SUPABASE_URL:'https://test.example',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_demo'}).direct,false);
assert.equal(esp1PublicConfig({SUPABASE_URL:url,SUPABASE_PUBLISHABLE_KEY:'sb_publishable_demo'}).direct,true);
console.log('ESP1 live: lectura acotada, ambas instalaciones, privacidad y datos faltantes');
