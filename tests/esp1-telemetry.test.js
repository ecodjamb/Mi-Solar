import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { authorizeEsp1, esp1Row, saveEsp1 } from '../server/esp1Telemetry.js';
import handler from '../api/index.js';

const device='0123456789ab';
const valid={id:'0123456789abcdef',device,version:'v0.3.0',sampleEpoch:1700000010,uptimeMs:10000,
  frames:{QPIGS:'230.0 50.0 230.0 50.0 1050 950 20 366 53.00 006 076 0034 0002 135.0 00.00 00000 11100010',QPIGS2:'000 0000.0 00000',QMOD:'B'}};
test('restricts credential, bound device, firmware schema, and supported queries',()=>{
  const token='f'.repeat(64),hash=createHash('sha256').update(token).digest('hex');
  assert.equal(authorizeEsp1('Bearer '+token,hash),true);
  assert.equal(authorizeEsp1('Bearer '+'0'.repeat(64),hash),false);
  assert.equal(esp1Row(valid,'aaaaaaaaaaaa'),null);
  assert.equal(esp1Row({...valid,frames:{...valid.frames,POP:'XX'}},device),null);
  assert.equal(esp1Row({...valid,frames:{QPIGS:'NAK'}},device),null);
});
test('preserves raw frames, decodes actual zeroes and leaves unknown time unset',()=>{
  assert.equal(esp1Row(valid,device).decoded.outputActiveW,950);
  assert.equal(esp1Row(valid,device).decoded.batteryDischargeA,0);
  assert.equal(esp1Row({...valid,sampleEpoch:undefined},device).sampled_at,null);
  assert.deepEqual(esp1Row(valid,device).frames,valid.frames);
  assert.equal(esp1Row(valid,device).installation,null);
});
test('same ESP1 can move between sites without guessing site from its ID',()=>{
  const v35={...valid,version:'v0.3.5',kind:'sample'};
  assert.equal(esp1Row({...v35,site:'arrayan'},device).installation,'arrayan');
  assert.equal(esp1Row({...v35,site:'puerto-montt'},device).installation,'puerto-montt');
  assert.equal(esp1Row(v35,device),null);
  assert.equal(esp1Row({...v35,site:'elsewhere'},device),null);
  assert.equal(esp1Row({...v35,site:'puerto-montt',kind:'location'},device),null);
});
test('stores idempotently without treating a storage outage as success',async()=>{
  const row=esp1Row(valid,device);
  assert.equal((await saveEsp1(row,async(path,opts)=>{
    assert.match(path,/on_conflict=device_id,sample_id/);
    assert.match(opts.headers.Prefer,/ignore-duplicates/);
    return [];
  })).duplicate,true);
  await assert.rejects(saveEsp1(row,async()=>null),{status:503});
});
test('HTTP route rejects unauthorized and invalid samples before storage',async(t)=>{
  const token='f'.repeat(64);
  const overrides={ESP1_TELEMETRY_DEVICE:device,ESP1_TELEMETRY_TOKEN_HASH:createHash('sha256').update(token).digest('hex'),
    SUPABASE_URL:'https://unit-test.invalid',SUPABASE_SECRET_KEY:'fixture'};
  const oldEnv=Object.fromEntries(Object.keys(overrides).map(k=>[k,process.env[k]]));
  Object.assign(process.env,overrides);
  t.after(()=>{for(const [k,v] of Object.entries(oldEnv)){if(v===undefined)delete process.env[k];else process.env[k]=v;}});
  const write=t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify([{sample_id:valid.id}]),{status:201}));
  async function request(authorization,body){
    const res={setHeader(){},end(value){this.body=JSON.parse(value);}};
    await handler({method:'POST',url:'/api/esp1/telemetry',headers:{authorization},body},res);
    return res;
  }
  assert.equal((await request('Bearer invalid',valid)).statusCode,401);
  assert.equal((await request('Bearer '+token,{...valid,device:'aaaaaaaaaaaa'})).statusCode,400);
  assert.equal(write.mock.callCount(),0);
  assert.deepEqual((await request('Bearer '+token,valid)).body,{ok:true,duplicate:false});
  assert.equal(write.mock.callCount(),1);
});
