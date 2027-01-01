import { rest } from './archive.js';
import { calculateSocCheckpoints, isolarSocPoint, projectUsefulSoc, displayedPercent, usablePercent } from './usableSoc.js';

const RPC='rpc/misolar_pm_soc_';
const writeJson=async (write,path,value)=>write(path,{method:'POST',body:JSON.stringify(value)});

// Parallel ESP1 and iSolar callbacks may compute the same work. Only the
// revision winner commits; losing callbacks never add energy a second time.
export async function advanceUsefulSoc(write=rest) {
  const work=await writeJson(write,RPC+'work',{});
  if(!work)return false;
  const states=calculateSocCheckpoints(work.base,work.esp,work.isolar,work.target);
  if(!states.length)return false;
  const last=states.at(-1);
  const summary=projectUsefulSoc(last,last.at,true);
  return await writeJson(write,RPC+'commit',{
    p_revision:work.revision,p_generation:work.generation,p_states:states,p_summary:publicUsefulSoc(summary)
  })===true;
}
export async function recordUsefulISolar(canonical,write=rest) {
  const point=isolarSocPoint(canonical);
  // Even an invalid sample can trigger settlement of a period with missing
  // data, so the clock never depends on a valid iSolar payload.
  const due=await writeJson(write,RPC+'isolar',{p_point:point});
  if(due)await advanceUsefulSoc(write);
}
export async function currentUsefulSoc(read=rest,now=Date.now()) {
  const rows=await read('pm_soc_v4_control?id=eq.1&select=state,started_at,dirty_from');
  if(!rows?.[0]?.state)return null;
  const result=projectUsefulSoc(rows[0].state,now);
  if(rows[0].dirty_from && Date.parse(rows[0].dirty_from)<rows[0].state.at-60000) {
    result.batterySocRecalculating=true;
  }
  return {telemetry:result,startedAt:rows[0].started_at};
}
export async function usefulSocHistory(read=rest) {
  const rows=await read('pm_soc_v4_checkpoints?select=at,state&order=at.desc&limit=576');
  return (rows||[]).reverse().map(row=>({at:row.at,...projectUsefulSoc(row.state,row.state.at,true)}));
}
export const historicalUsefulSoc=(state)=>usablePercent(state?.energyComparison?.cycle?.remainingWh);
export const monitorUsefulSoc=displayedPercent;
export function publicUsefulSoc(telemetry) {
  if(!telemetry)return {};
  const keys=['batterySocScale','batterySocVersion','batteryDisplaySocMethod','batteryDisplayEnergyAvailableWh',
    'batteryDisplayEnergyRemainingWh','batteryDisplayEnergyIncomplete','batteryDisplayGapEstimatedWh',
    'batteryDisplayGapProvisional','batteryFloatBaseAt','batterySocWarning','batterySocColor','batterySocLastUpdate',
    'batteryDataStale','batterySocSource','batterySocConfidence','batterySocPendingCalibration','batterySocFullConfirmed',
    'batteryAvailableWh','batteryUsableCapacityWh','batteryTodayChargeWh','batteryTodayDischargeWh','batteryEnergyStatus','batterySocRecalculating'];
  const soc=displayedPercent(telemetry.batteryDisplaySoc);
  return {...Object.fromEntries(keys.filter(k=>Object.hasOwn(telemetry,k)).map(k=>[k,telemetry[k]])),
    batteryDisplaySoc:soc,batterySoc:soc,batterySocCalculated:soc,batteryCapacity:soc};
}
