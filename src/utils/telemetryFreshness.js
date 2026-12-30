export const ESP1_REPORT_MS=5_000;
export const ISOLAR_REPORT_MS=5*60_000;
export const ESP1_MAX_AGE_MS=3*ESP1_REPORT_MS;
export const ISOLAR_MAX_AGE_MS=3*ISOLAR_REPORT_MS;

export function isTelemetryFresh(source,sampledAt,now=Date.now()){
  const stamp=typeof sampledAt==='number'?sampledAt:sampledAt instanceof Date?sampledAt.getTime():typeof sampledAt==='string'?Date.parse(sampledAt):NaN;
  const age=now-stamp;
  return Number.isFinite(age)&&(source==='esp1'
    ? age>=-2500&&age<ESP1_MAX_AGE_MS
    : age>=-60_000&&age<ISOLAR_MAX_AGE_MS);
}
