import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {authorizePantallaDomotics,lightBinding,runPantallaDomotics} from '../server/pantallaDomotics.js';

const token='a'.repeat(43);
const env={PANTALLA1_DOMOTICS_TOKEN_SHA256:createHash('sha256').update(token).digest('hex')};
assert.throws(()=>authorizePantallaDomotics('Bearer '+token,{}),{status:503});
assert.throws(()=>authorizePantallaDomotics(null,env),{status:401});
assert.throws(()=>authorizePantallaDomotics('Bearer '+'b'.repeat(43),env),{status:401});
assert.doesNotThrow(()=>authorizePantallaDomotics('Bearer '+token,env));
const pool={a1_device_id:'pump_1',a2_device_id:'pump_2'};
assert.equal(lightBinding(env,pool),null);
assert.equal(lightBinding({...env,PANTALLA1_TECHITO_DEVICE_ID:'pump_2',PANTALLA1_TECHITO_FUNCTION:'switch_1'},pool),null);
assert.deepEqual(lightBinding({...env,PANTALLA1_TECHITO_DEVICE_ID:'relay_3',PANTALLA1_TECHITO_FUNCTION:'switch_2'},pool),{id:'relay_3',code:'switch_2'});
await assert.rejects(()=>runPantallaDomotics('arbitrary-command',env,2),{status:400});
await assert.rejects(()=>runPantallaDomotics('pool-start',env),{status:409});
await assert.rejects(()=>runPantallaDomotics('pool-start',env,2),{status:400});

const api=readFileSync(new URL('../api/index.js',import.meta.url),'utf8');
const section=api.slice(api.indexOf("if(route==='pantalla1/domotica'"),api.indexOf('const poolAutomation ='));
assert.ok(section.indexOf('authorizePantallaDomotics(')>=0);
assert.ok(section.indexOf('authorizePantallaDomotics(')<section.indexOf('runPantallaDomotics('));

// Simulate both contactors and the existing DB lock; never call real equipment.
Object.assign(process.env,{
  SUPABASE_URL:'https://db.invalid',SUPABASE_PUBLISHABLE_KEY:'test',MISOLAR_DB_KEY:'test',
  TUYA_API_REGION:'us',TUYA_CLIENT_ID:'test',TUYA_CLIENT_SECRET:'test',TUYA_USER_UID:'test',
});
const config={site_id:2,a1_device_id:'pump_1',a2_device_id:'pump_2',a1_function_code:'switch',a2_function_code:'switch',
  a1_to_a2_delay_seconds:30,a2_to_a1_delay_seconds:30,a2_cooldown_seconds:300,manual_override_seconds:1800,
  push_preferences:{circuit_started:false,a1_on:false,a2_on:false,a2_off:false,a1_off:false,errors:false}};
const relays={pump_1:false,pump_2:false};const online={pump_1:true,pump_2:true};
let events=[],failAtPause=null;
const realFetch=globalThis.fetch,realTimeout=globalThis.setTimeout;
globalThis.setTimeout=(cb,delay,...args)=>{
  if(delay===30000){events.push('30s');if(failAtPause)failAtPause();}
  return realTimeout(cb,0,...args);
};
globalThis.fetch=async(url,options)=>{
  const path=new URL(url).pathname;
  if(path.endsWith('/rpc/misolar_pool_automation_backend')){
    const {p_operation}=JSON.parse(options.body);
    return Response.json(p_operation==='get'?{config,state:null}:p_operation==='claim'?{runtime:{}}:true);
  }
  if(path==='/v1.0/token')return Response.json({success:true,result:{access_token:'test',expire_time:3600}});
  const id=path.split('/').find(value=>value.startsWith('pump_'));
  assert.ok(id in relays);
  const answer=result=>Response.json({success:true,result});
  if(path.endsWith('/specification'))return answer({functions:[{code:'switch',type:'Boolean'}]});
  if(path.endsWith('/commands')){
    relays[id]=JSON.parse(options.body).commands[0].value;
    events.push(`${id}:${relays[id]}`);return answer(true);
  }
  return answer({online:online[id],status:[{code:'switch',value:relays[id]}]});
};
try{
  const run=action=>runPantallaDomotics(action,env,2);
  const blocked=async action=>{events=[];await assert.rejects(()=>run(action),{status:409});assert.deepEqual(events,[]);};
  await blocked('heat-on');
  await run('pool-on');assert.deepEqual(events,['pump_1:true']);
  events=[];await run('heat-on');assert.deepEqual(events,['30s','pump_2:true']);
  await blocked('pool-off');
  await run('heat-off');assert.deepEqual(events,['pump_2:false']);
  events=[];await run('pool-off');assert.deepEqual(events,['30s','pump_1:false']);
  relays.pump_1=true;online.pump_2=false;await blocked('pool-off');online.pump_2=true;
  failAtPause=()=>{relays.pump_1=false;};events=[];
  await assert.rejects(()=>run('heat-on'),{status:409});assert.deepEqual(events,['30s']);
  failAtPause=()=>{relays.pump_2=true;};relays.pump_1=true;events=[];
  await assert.rejects(()=>run('pool-off'),{status:409});assert.deepEqual(events,['30s']);
  failAtPause=null;relays.pump_2=false;config.a1_to_a2_delay_seconds=5;await blocked('heat-on');
  config.control_mode='automatic';await blocked('pool-off');
}finally{
  globalThis.fetch=realFetch;globalThis.setTimeout=realTimeout;
}
console.log('Pantalla 1 domótica: autenticación, lista de acciones y vínculo de luces verificados.');
