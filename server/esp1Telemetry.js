import { createHash, timingSafeEqual } from 'node:crypto';
import { rest } from './archive.js';
import { liveEsp1Sample } from './esp1Live.js';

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
  if (epoch != null && (!Number.isInteger(epoch) || epoch < 1700000000 || epoch * 1000 > now + 300000)) return null;
  // PI30 core fields only. Optional model-specific fields are preserved verbatim,
  // never guessed or promoted into canonical i.Solar telemetry.
  const fields = frames.QPIGS.trim().split(/ +/);
  if (fields.length < metrics.length || !fields.slice(0,metrics.length).every(x => /^-?\d{1,8}(?:\.\d{1,4})?$/.test(x))) return null;
  const decoded = Object.fromEntries(metrics.map((name, i) => [name, Number(fields[i])]));
  return { device_id: device, sample_id: body.id, sampled_at: epoch == null ? null : new Date(epoch * 1000).toISOString(),
    uptime_ms: body.uptimeMs, firmware_version: body.version, installation: body.site ?? null, frames, decoded };
}

export async function saveEsp1(row, write = rest) {
  if (!row?.sampled_at || !row?.installation) return {ok:true,duplicate:false,archived:false};
  // Decode against the original capture time. The DB accepts a delayed
  // replay in its historical minute without using it for the live display.
  const sample=liveEsp1Sample(row,row.installation,Date.parse(row.sampled_at));
  if (!sample) return {ok:true,duplicate:false,archived:false};
  const result = await write('rpc/misolar_record_esp1_minute', {
    method: 'POST', body: JSON.stringify({
      p_installation:row.installation,p_sampled_at:row.sampled_at,
      p_sample_id:`${row.device_id}:${row.sample_id}`,p_realtime:sample.realtime
    })
  });
  if (result?.ok!==true||result.archived!==true||typeof result.duplicate!=='boolean')
    throw Object.assign(new Error('Archivo ESP32-1 no disponible.'), { status: 503 });
  return {ok:true,duplicate:result.duplicate,archived:true};
}
