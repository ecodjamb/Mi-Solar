import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { authorizeEsp1, esp1Row, readEsp1Backups, saveEsp1 } from '../server/esp1Telemetry.js';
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
  const row=esp1Row({...valid,version:'v0.3.8',kind:'sample',site:'arrayan'},device);
  assert.equal((await saveEsp1(row,async(path,opts)=>{
    assert.equal(path,'rpc/misolar_record_esp1_minute');
    const payload=JSON.parse(opts.body);
    assert.equal(payload.p_installation,'arrayan');
    assert.equal(payload.p_sample_id,`${device}:${valid.id}`);
    assert.equal(payload.p_realtime.acOutputActivePowerTotal,950);
    assert.ok(!Object.hasOwn(payload.p_realtime,'frames'));
    return {ok:true,duplicate:true,archived:true};
  })).duplicate,true);
  await assert.rejects(saveEsp1(row,async()=>null),{status:503});
  const clockless={...row,sampled_at:null};
  assert.equal((await saveEsp1(clockless,async()=>assert.fail('Clockless data must not be assigned a minute'))).archived,false);
});
test('HTTP route rejects unauthorized and invalid samples before storage',async(t)=>{
  const token='f'.repeat(64);
  const overrides={ESP1_TELEMETRY_DEVICE:device,ESP1_TELEMETRY_TOKEN_HASH:createHash('sha256').update(token).digest('hex'),
    SUPABASE_URL:'https://unit-test.invalid',SUPABASE_SECRET_KEY:'fixture'};
  const oldEnv=Object.fromEntries(Object.keys(overrides).map(k=>[k,process.env[k]]));
  Object.assign(process.env,overrides);
  t.after(()=>{for(const [k,v] of Object.entries(oldEnv)){if(v===undefined)delete process.env[k];else process.env[k]=v;}});
  const write=t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify({ok:true,duplicate:false,archived:true}),{status:200}));
  async function request(authorization,body){
    const res={setHeader(){},end(value){this.body=JSON.parse(value);}};
    await handler({method:'POST',url:'/api/esp1/telemetry',headers:{authorization},body},res);
    return res;
  }
  assert.equal((await request('Bearer invalid',valid)).statusCode,401);
  assert.equal((await request('Bearer '+token,{...valid,device:'aaaaaaaaaaaa'})).statusCode,400);
  assert.equal(write.mock.callCount(),0);
  assert.deepEqual((await request('Bearer '+token,{...valid,version:'v0.3.8',kind:'sample',site:'arrayan'})).body,{ok:true,duplicate:false,archived:true});
  assert.equal(write.mock.callCount(),1);
});

test('a five-minute replay preserves original raw frames, site and timestamp before acknowledging',async()=>{
  const row=esp1Row({...valid,version:'v0.3.9',kind:'sample',site:'puerto-montt',backup:true},device);
  const calls=[];
  const ack=await saveEsp1(row,async(path,options)=>{
    calls.push(path);
    if(path.startsWith('esp1_voltronic_samples')){
      assert.match(options.headers.Prefer,/ignore-duplicates/);
      const stored=JSON.parse(options.body);
      assert.equal(stored.sampled_at,row.sampled_at);
      assert.equal(stored.installation,'puerto-montt');
      assert.deepEqual(stored.frames,valid.frames);
      assert.ok(!('backup' in stored));
      return [];
    }
    return {ok:true,archived:true,duplicate:true};
  });
  assert.equal(calls.length,2);
  assert.deepEqual(ack,{ok:true,duplicate:true,archived:true,backupArchived:true});
  await assert.rejects(saveEsp1(row,async()=>null),{status:503});
});

test('backups are searched by installation and original capture day',async()=>{
  const start='2026-12-29T03:00:00Z',end='2026-12-30T03:00:00Z';
  const rows=await readEsp1Backups('site:2',start,end,{lookup:async()=>2,read:async(path)=>{
    const uri=new URL('https://storage.invalid/'+path);
    assert.equal(uri.searchParams.get('installation'),'eq.arrayan');
    assert.deepEqual(uri.searchParams.getAll('sampled_at'),['gte.2026-12-29T03:00:00.000Z','lt.2026-12-30T03:00:00.000Z']);
    return [{sample_id:valid.id}];
  }});
  assert.equal(rows.length,1);
  await assert.rejects(readEsp1Backups('site:2',end,start),{status:400});
});
