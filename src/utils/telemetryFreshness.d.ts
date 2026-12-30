export const ESP1_REPORT_MS:number;
export const ISOLAR_REPORT_MS:number;
export const ESP1_MAX_AGE_MS:number;
export const ISOLAR_MAX_AGE_MS:number;
export function isTelemetryFresh(source:'esp1'|'isolar',sampledAt?:unknown,now?:number):boolean;
