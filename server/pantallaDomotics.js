import { createHash, timingSafeEqual } from 'node:crypto';
import { controlPoolCircuit, getPoolSolarAutomation, readPanelPoolState } from './poolSolarAutomation.js';
import { readTuyaBooleanState, sendTuyaBooleanCommandConfirmed } from './tuya.js';

const SITE=2; // El Arrayán, the installation with the configured pool circuit.
const error=(message,status)=>Object.assign(new Error(message),{status});

export function authorizePantallaDomotics(header, env=process.env) {
  const expected=env.PANTALLA1_DOMOTICS_TOKEN_SHA256||'';
  if(!/^[a-f0-9]{64}$/.test(expected))throw error('Pantalla 1 aún no está vinculada.',503);
  const token=typeof header==='string'&&header.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  if(!token||!timingSafeEqual(createHash('sha256').update(token).digest(),Buffer.from(expected,'hex'))){
    throw error('Pantalla 1 no autorizada.',401);
  }
}

export function lightBinding(env,config) {
  const id=env.PANTALLA1_TECHITO_DEVICE_ID||'',code=env.PANTALLA1_TECHITO_FUNCTION||'';
  if(!/^[A-Za-z0-9_-]{4,64}$/.test(id)||!/^(?:switch(?:_\d+)?|power)$/.test(code))return null;
  if(!config?.a1_device_id||!config?.a2_device_id||[config.a1_device_id,config.a2_device_id].includes(id))return null;
  return {id,code};
}

export async function pantallaDomoticsStatus(env=process.env) {
  const {config}=await getPoolSolarAutomation(SITE);
  const poolConfigured=Boolean(config?.a1_device_id&&config?.a2_device_id&&config.a1_function_code&&config.a2_function_code&&config.a1_device_id!==config.a2_device_id);
  const light=lightBinding(env,config);
  const [pool,lights]=await Promise.all([
    poolConfigured?readPanelPoolState(config).catch(()=>null):null,
    light?readTuyaBooleanState(light.id,light.code).then(state=>state.online?state.on:null).catch(()=>null):null,
  ]);
  return {pool,lights,poolConfigured,lightConfigured:Boolean(light),startDelay:config?.a1_to_a2_delay_seconds??null,stopDelay:config?.a2_to_a1_delay_seconds??null};
}

export async function runPantallaDomotics(action,env=process.env) {
  if(action==='pool-start'||action==='pool-stop'){
    return controlPoolCircuit(null,SITE,action==='pool-start'?'start':'stop',{panel:true});
  }
  if(action!=='light-on'&&action!=='light-off')throw error('Acción no válida.',400);
  const {config}=await getPoolSolarAutomation(SITE);
  const light=lightBinding(env,config);
  if(!light)throw error('Luces Techito no está vinculado.',409);
  const desired=action==='light-on';
  const state=await readTuyaBooleanState(light.id,light.code);
  if(!state.online)throw error('El interruptor no está disponible.',409);
  if(state.on!==desired){
    const confirmed=await sendTuyaBooleanCommandConfirmed(light.id,light.code,desired);
    if(!confirmed.online||confirmed.on!==desired)throw error('No se confirmó el interruptor.',502);
  }
  return {ok:true,lights:desired};
}
