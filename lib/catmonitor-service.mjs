import { createHash } from 'node:crypto';
import { createStateStore, StateError } from './catmonitor-store.mjs';
import { validateProfile, validateWeight, validateMaintenanceEvent, validateSettings, MAINTENANCE_TYPES } from './catmonitor-validation.mjs';
import { calculateDietPlan } from './diet.mjs';
import { buildMaintenance, mergeTelemetry } from './maintenance.mjs';
import { collectTelemetry } from './telemetry.mjs';
import { importIdentifiedWeights, reconcileImportedWeights, retainMeasurements } from './weight-sync.mjs';

const clone = value => JSON.parse(JSON.stringify(value));
const hash = value => createHash('sha256').update(value).digest('hex').slice(0,24);
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])])) : value;
const same = (a,b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));

export function deriveState(state, { now = Date.now(), env = process.env, configured = true } = {}) {
  const settings = clone(state.settings);
  const modelSettings = clone(settings.maintenance || {byDeviceRef:{}});
  modelSettings.byDeviceRef ||= {};
  for(const device of state.telemetry?.devices || []) {
    modelSettings.byDeviceRef[device.ref] ||= {};
    for(const type of MAINTENANCE_TYPES) modelSettings.byDeviceRef[device.ref][type] = {leadHours:settings.notifications?.leadHours || 24,...modelSettings.byDeviceRef[device.ref][type]};
  }
  const maintenance = buildMaintenance({ now, telemetry:state.telemetry, maintenanceEvents:state.maintenanceEvents, settings:modelSettings });
  const measurements = reconcileImportedWeights({profiles:state.profiles,measurements:state.measurements}).measurements;
  const dietPlans = Object.fromEntries(state.profiles.map(profile=>[profile.id,calculateDietPlan(profile,measurements.filter(m=>m.catId===profile.id),now)]));
  const alerts = (maintenance.cards || []).filter(card=>['soon','due','alert'].includes(card.status)).map(card=>({
    key:hash(`${card.deviceRef}:${card.type}:${card.cycleKey || 'initial'}:${card.status}`),
    deviceRef:card.deviceRef,provider:card.provider || state.telemetry?.devices?.find(d=>d.ref===card.deviceRef)?.provider || null,type:card.type,label:card.label,status:card.status,
    deviceName:state.telemetry?.devices?.find(d=>d.ref===card.deviceRef)?.name || 'Device',
    dueAt:card.dueAt,remindAt:card.remindAt,confidence:card.confidence,basis:card.basis,cycleKey:card.cycleKey,
  }));
  const external = env.CATMONITOR_EXTERNAL_MONITOR_ENABLED === 'true';
  const emailEnabled = settings.notifications?.emailEnabled === true;
  return { ok:true,revision:state.revision,profiles:state.profiles,measurements,maintenanceEvents:state.maintenanceEvents,settings,
    telemetry:state.telemetry,dietPlans,maintenance,alerts,weightSync:state.monitor?.weightSync || null,
    storage:{configured,durable:configured},
    delivery:{mode:settings.notifications?.deliveryMode || 'chatgpt-gmail',configured:external,status:external?(emailEnabled?'scheduled':'email_paused'):'not_configured',
      cadenceMinutes:external?60:null,recipientLabel:'Your connected Gmail account',lastRefreshAt:state.monitor?.lastRefreshAt || null,
      note:external?'The connected monitor checks hourly. Email is sent only for an eligible alert; a refresh timestamp is not an email-delivery receipt.':'Connect a scheduled monitor before enabling background email alerts.'},
    checkedAt:new Date(now).toISOString() };
}

export function createCatmonitorService({ store=createStateStore(), collect=collectTelemetry, now=Date.now, env=process.env }={}) {
  async function read({refresh=false}={}) {
    let item=await store.read();
    if(refresh && (!item.state.monitor?.lastRefreshAt || now()-Date.parse(item.state.monitor.lastRefreshAt)>60_000)) {
      const next=await collect({now:now(),budgetMs:40000});
      for(let attempt=0;attempt<3;attempt++) {
        const state=clone(item.state);
        state.telemetry=mergeTelemetry(state.telemetry,next,{maxEvents:5000,maxObservations:2000,retentionDays:180});
        const synced=importIdentifiedWeights({profiles:state.profiles,measurements:state.measurements,telemetry:state.telemetry,now:now()});state.measurements=synced.measurements;
        state.monitor={...state.monitor,weightSync:synced.stats,lastRefreshAt:new Date(now()).toISOString(),lastSuccessfulRefreshAt:next.errors?.length?state.monitor?.lastSuccessfulRefreshAt || null:new Date(now()).toISOString()};
        try { item=await store.write(state,item.etag);break; }
        catch(error){if(error.code!=='REVISION_CONFLICT'||attempt===2)throw error;item=await store.read();}
      }
    }
    return deriveState(item.state,{now:now(),env,configured:store.configured});
  }
  async function mutate(body) {
    const item=await store.read();
    const state=clone(item.state);
    const operations=['save_profile','log_weight','log_maintenance','save_settings'];
    if(!operations.includes(body.operation)) throw new StateError('INVALID_OPERATION','Choose a supported profile or maintenance action.');
    const requestId=body.requestId;
    if(requestId!==undefined && !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId)) throw new StateError('INVALID_REQUEST_ID','Use a valid request identifier.');
    const signature=hash(JSON.stringify(stable({...body,revision:undefined,requestId:undefined})));
    const prior=requestId && state.recentRequests?.find(r=>r.id===requestId);
    if(prior) {if(prior.signature!==signature)throw new StateError('REQUEST_ID_REUSED','This save identifier belongs to a different change.',409);return deriveState(state,{now:now(),env,configured:store.configured});}
    let value;
    if(body.operation==='save_profile') value=validateProfile(body.profile,now());
    if(body.operation==='log_weight') value=validateWeight(body.measurement,state.profiles,now());
    if(body.operation==='log_maintenance') value=validateMaintenanceEvent(body.event,state.telemetry?.devices || [],now());
    if(body.operation==='save_settings') value=validateSettings(body.settings);
    const list=body.operation==='log_weight'?state.measurements:body.operation==='log_maintenance'?state.maintenanceEvents:null;
    if(list){const existing=list.find(x=>x.id===value.id);if(existing){if(!same(existing,value))throw new StateError('RECORD_ID_REUSED','This record identifier is already in use.',409);return deriveState(state,{now:now(),env,configured:store.configured});}}
    if(!Number.isInteger(body.revision) || body.revision!==state.revision) throw new StateError('REVISION_CONFLICT','The data changed in another session. Reload before saving.',409);
    if(body.operation==='save_profile') {if(value.vendorCatRef&&state.profiles.some(p=>p.id!==value.id&&p.vendorCatRef===value.vendorCatRef))throw new StateError('CAT_ALREADY_MAPPED','That vendor cat is already linked to another saved profile.',409);const index=state.profiles.findIndex(p=>p.id===value.id);if(index<0){if(state.profiles.length>=20)throw new StateError('PROFILE_LIMIT','This household supports up to 20 cats.');state.profiles.push(value);}else state.profiles[index]=value;}
    if(body.operation==='save_profile') {
      // A changed cat binding/unit must take effect before deriving a diet.
      // Retained, confirmed telemetry can rebuild imports under the new mapping.
      const synced=importIdentifiedWeights({profiles:state.profiles,measurements:state.measurements,telemetry:state.telemetry,now:now()});
      state.measurements=synced.measurements;state.monitor={...state.monitor,weightSync:synced.stats};
    }
    if(body.operation==='log_weight') {state.measurements.push(value);state.measurements=retainMeasurements(state.measurements);}
    if(body.operation==='log_maintenance') {state.maintenanceEvents.push(value);state.maintenanceEvents.sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));state.maintenanceEvents=state.maintenanceEvents.slice(0,2000);}
    if(body.operation==='save_settings') {
      state.settings={...state.settings,...value,notifications:{...state.settings.notifications,...value.notifications},maintenance:{byDeviceRef:{...state.settings.maintenance?.byDeviceRef}}};
      for(const[ref,types]of Object.entries(value.maintenance?.byDeviceRef || {})) {state.settings.maintenance.byDeviceRef[ref] ||= {};for(const[type,config]of Object.entries(types))state.settings.maintenance.byDeviceRef[ref][type]={...state.settings.maintenance.byDeviceRef[ref][type],...config};}
    }
    if(requestId)state.recentRequests=[...(state.recentRequests || []),{id:requestId,signature}].slice(-100);
    const saved=await store.write(state,item.etag);
    return deriveState(saved.state,{now:now(),env,configured:store.configured});
  }
  return {read,mutate};
}
