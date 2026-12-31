import { createHash, timingSafeEqual } from 'node:crypto';
import { findSiteId, rest } from './archive.js';
import { liveEsp1Sample } from './esp1Live.js';
import { advanceUsefulSoc } from './usableSocStore.js';

const queries = new Set(['QPIGS', 'QPIGS2', 'QPIRI', 'QMOD', 'QPIWS', 'QPI', 'QID', 'QVFW', 'QVFW2', 'QVFW3', 'QFLAG', 'QBOOT', 'QT', 'QDI', 'QET', 'QMCHGCR', 'QMUCHGCR', 'QOPM']);
const metrics = ['gridVoltageV','gridFrequencyHz','outputVoltageV','outputFrequencyHz','outputApparentVA','outputActiveW','outputLoadPercent','busVoltageV','batteryVoltageV','batteryChargeA','batteryPercent','heatsinkTempC','pvInputA','pvInputV','batteryVoltageFromSccV','batteryDischargeA'];

export function authorizeEsp1(header, expected = process.env.ESP1_TELEMETRY_TOKEN_HASH) {
  if (!/^[a-f0-9]{64}$/.test(expected || '') || typeof header !== 'string') return false;
  const match = /^Bearer ([a-f0-9]{64})$/.exec(header);
  return !!match && timingSafeEqual(createHash('sha256').update(match[1]).digest(), Buffer.from(expected, 'hex'));
}

export function esp1Row(body, device, now = Date.now()) {
  if (!body || !/^[a-f0-9]{12}$/.test(device || '') || body.device !== device ||
    !/^[a-f0-9]{16}$/.test(body.id || '') || typeof body.id !== 'string' ||
    typeof body.version !== 'string' || !/^v\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(body.version) ||
    !Number.isInteger(body.uptimeMs) || body.uptimeMs < 0 || body.uptimeMs > 0xffffffff ||
    !body.frames || typeof body.frames !== 'object' || Array.isArray(body.frames)) return null;
  const frames = body.frames;
  const isLegacy = /^v0\.(?:[0-2]\.\d+|3\.[0-4])$/.test(body.version);
  if (body.site == null ? !isLegacy || body.kind != null : !['arrayan','puerto-montt'].includes(body.site) || body.kind !== 'sample') return null;
  if (typeof frames.QPIGS !== 'string' || Object.entries(frames).some(([k,v]) =>
    !queries.has(k) || typeof v !== 'string' || !/^[ -~]{1,509}$/.test(v))) return null;
  const epoch = body.sampleEpoch;
  if (body.backup != null && typeof body.backup !== 'boolean') return null;
  if (epoch != null && (!Number.isInteger(epoch) || epoch < 1700000000 || epoch * 1000 > now + 300000)) return null;
  // PI30 core fields only. Optional model-specific fields are preserved verbatim,
  // never guessed or promoted into canonical i.Solar telemetry.
  const fields = frames.QPIGS.trim().split(/ +/);
  if (fields.length < metrics.length || !fields.slice(0,metrics.length).every(x => /^-?\d{1,8}(?:\.\d{1,4})?$/.test(x))) return null;
  const decoded = Object.fromEntries(metrics.map((name, i) => [name, Number(fields[i])]));
  return { device_id: device, sample_id: body.id, sampled_at: epoch == null ? null : new Date(epoch * 1000).toISOString(),
    uptime_ms: body.uptimeMs, firmware_version: body.version, installation: body.site ?? null, frames, decoded,
    ...(body.backup === true ? { backup: true } : {}) };
}

export async function saveEsp1(row, write = rest) {
  if (!row?.sampled_at || !row?.installation) return {ok:true,duplicate:false,archived:false};
  // Decode against the original capture time. The DB accepts a delayed
  // replay in its historical minute without using it for the live display.
  const sample=liveEsp1Sample(row,row.installation,Date.parse(row.sampled_at));
  if (!sample) return {ok:true,duplicate:false,archived:false};
  if (row.backup) {
    const {backup, ...stored}=row;
    const rows=await write('esp1_voltronic_samples?on_conflict=device_id,sample_id&select=sample_id', {
      method:'POST', headers:{Prefer:'resolution=ignore-duplicates,return=representation'}, body:JSON.stringify(stored)
    });
    // Empty array is the acknowledgement for a known duplicate. Null is
    // not an acknowledgement (e.g. storage not configured).
    if (!Array.isArray(rows)) throw Object.assign(new Error('Respaldo ESP32-1 no disponible.'), {status:503});
  }
  const result = await write('rpc/misolar_record_esp1_minute', {
    method: 'POST', body: JSON.stringify({
      p_installation:row.installation,p_sampled_at:row.sampled_at,
      p_sample_id:`${row.device_id}:${row.sample_id}`,p_realtime:sample.realtime
    })
  });
  if (result?.ok!==true||result.archived!==true||typeof result.duplicate!=='boolean')
    throw Object.assign(new Error('Archivo ESP32-1 no disponible.'), { status: 503 });
  if(row.installation==='puerto-montt'&&result.socDue===true) {
    try { await advanceUsefulSoc(write); } catch(error) { console.error('[PM SOC] No se pudo actualizar; se reintentará con el siguiente dato.',String(error?.message||error)); }
  }
  return {ok:true,duplicate:result.duplicate,archived:true,...(row.backup?{backupArchived:true}:{})};
}

export async function readEsp1Backups(reference,start,end,{read=rest,lookup=findSiteId,offset=0}={}){
  const from=Date.parse(start),to=Date.parse(end);
  if(!Number.isFinite(from)||!Number.isFinite(to)||to<=from||to-from>26*3600_000)
    throw Object.assign(new Error('Selecciona un solo día para recuperar el respaldo.'),{status:400});
  if(!Number.isInteger(offset)||offset<0||offset>20_000)throw Object.assign(new Error('Posición de respaldo inválida.'),{status:400});
  const id=Number(await lookup(reference));
  const installation=id===2?'arrayan':id===3?'puerto-montt':null;
  if(!installation)return [];
  const query=new URLSearchParams({installation:'eq.'+installation,select:'sampled_at,sample_id,firmware_version,frames,decoded',
    order:'sampled_at.asc,sample_id.asc',limit:'300',offset:String(offset)});
  query.append('sampled_at','gte.'+new Date(from).toISOString());
  query.append('sampled_at','lt.'+new Date(to).toISOString());
  const page=await read('esp1_voltronic_samples?'+query);
  if(!Array.isArray(page))throw Object.assign(new Error('Archivo ESP32-1 no disponible.'),{status:503});
  return page;
}
