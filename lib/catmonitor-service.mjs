import { createHash } from 'node:crypto';
import { createStateStore, StateError, newId } from './catmonitor-store.mjs';
import { validateProfile, validateWeight, validateBodyMeasurement, validateMaintenanceEvent, validateSettings, MAINTENANCE_TYPES } from './catmonitor-validation.mjs';
import { calculateDietPlan } from './diet.mjs';
import { buildMaintenance, mergeTelemetry } from './maintenance.mjs';
import { collectTelemetry } from './telemetry.mjs';
import { importIdentifiedWeights, reconcileImportedWeights, retainMeasurements } from './weight-sync.mjs';
import { activeMeasurementRecords, bodyValues, buildBodyTrends, ensureMeasurementHistory, historyWithStatus, MEASUREMENT_HISTORY_LIMIT, synchronizeProfileBodies, uniqueRecords, weightHistoryRecords } from './measurement-history.mjs';
import { buildBathroomTrends } from './bathroom-trends.mjs';

const clone = value => JSON.parse(JSON.stringify(value));
const hash = value => createHash('sha256').update(value).digest('hex').slice(0,24);
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])])) : value;
const same = (a,b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));

function ensureHistoryCapacity(records, additions = 1) {
  if(records.length+additions>MEASUREMENT_HISTORY_LIMIT)throw new StateError('MEASUREMENT_HISTORY_FULL','Measurement history has reached its capacity. Existing readings and corrections have been preserved.',413);
}
function assertCorrection(value, records, activeIds) {
  if(!value.supersedesId)return;
  if(value.supersedesId===value.id)throw new StateError('INVALID_CORRECTION','A correction must have a new record identifier.');
  const target=records.find(row=>row.id===value.supersedesId);
  if(!target||target.catId!==value.catId)throw new StateError('INVALID_CORRECTION','Choose an existing measurement for this cat.');
  if(!activeMeasurementRecords(records).some(row=>row.id===target.id)||activeIds&&!activeIds.has(target.id))throw new StateError('MEASUREMENT_ALREADY_CORRECTED','This reading is no longer current. Reload its latest correction before saving.',409);
}
function sameRecord(existing, value, kind) {
  const ignored=new Set(['recordedAt','legacy','isCurrent','supersededBy','excludedReason']);
  if(kind==='body')ignored.add('source');
  return same(Object.fromEntries(Object.entries(existing).filter(([key])=>!ignored.has(key))),value);
}
function revalidateCorrectedBaselines(records, history) {
  if(!history.some(row=>row.supersedesId))return {accepted:records,rejected:[]};
  const baselines=records.filter(row=>['manual','owner','scale','veterinarian'].includes(row.source)&&Number.isFinite(row.weightKg)&&row.weightKg>0&&Number.isFinite(Date.parse(row.measuredAt)));
  const accepted=[],rejected=[];
  for(const row of records) {
    if(row.source!=='litterbox'){accepted.push(row);continue;}
    const at=Date.parse(row.measuredAt), candidates=baselines.filter(item=>item.catId===row.catId&&Math.abs(Date.parse(item.measuredAt)-at)<=90*86_400_000);
    candidates.sort((a,b)=>Math.abs(Date.parse(a.measuredAt)-at)-Math.abs(Date.parse(b.measuredAt)-at));
    const baseline=candidates[0];
    // Same plausibility gate as passive import. A corrected baseline must also
    // invalidate old imports that were admitted using its erroneous value.
    if(!baseline||row.weightKg<0.5||row.weightKg>30||Math.abs(row.weightKg-baseline.weightKg)/baseline.weightKg>0.20)rejected.push(row);
    else accepted.push(row);
  }
  return {accepted,rejected};
}
function effectiveWeights(state) {
  const history=weightHistoryRecords(state);
  const reconciled=reconcileImportedWeights({profiles:state.profiles,measurements:activeMeasurementRecords(history)}).measurements;
  return revalidateCorrectedBaselines(reconciled,history).accepted;
}
function syncWeights(state, now) {
  const audit=weightHistoryRecords(state), active=activeMeasurementRecords(audit), activeIds=new Set(active.map(row=>row.id));
  const reconciled=reconcileImportedWeights({profiles:state.profiles,measurements:active});
  const checked=revalidateCorrectedBaselines(reconciled.measurements,audit);
  // A deliberately corrected device event must not reappear on the next poll.
  const correctedEvents=new Set(audit.filter(row=>!activeIds.has(row.id)&&row.sourceEventId).map(row=>row.sourceEventId));
  for(const row of checked.rejected)if(row.sourceEventId)correctedEvents.add(row.sourceEventId);
  const telemetry=correctedEvents.size?{...state.telemetry,events:(state.telemetry?.events||[]).filter(event=>!correctedEvents.has(event.id))}:state.telemetry;
  const synced=importIdentifiedWeights({profiles:state.profiles,measurements:checked.accepted,telemetry,now});
  synced.stats.removedStaleImports+=reconciled.removedStaleImports;
  synced.stats.excludedByCorrectedBaseline=checked.rejected.length;
  // Keep rejected machine values visible in the bounded passive audit. Owner
  // corrections and their originals remain separately protected in history.
  state.measurements=retainMeasurements(uniqueRecords(synced.measurements,checked.rejected));
  state.monitor={...state.monitor,weightSync:synced.stats};
  return synced;
}
function appendProfileMeasurement(state, previous, profile, now) {
  const before=bodyValues(previous), values=bodyValues(profile), keys=Object.keys(values);
  if(!keys.length)return;
  const changed=keys.some(key=>before[key]!==values[key]) || ((profile.body?.measuredAt||null)!==(previous?.body?.measuredAt||null));
  if(!changed)return;
  ensureHistoryCapacity(state.bodyMeasurements);
  state.bodyMeasurements.push({id:newId(),catId:profile.id,...values,measuredAt:profile.body?.measuredAt||null,recordedAt:new Date(now).toISOString(),source:'profile_update',legacy:false,...(profile.body?.notes?{notes:profile.body.notes}:{})});
}

export function deriveState(state, { now = Date.now(), env = process.env, configured = true } = {}) {
  // Derivation migrates a copy, so an ordinary read never mutates saved state.
  state=synchronizeProfileBodies(ensureMeasurementHistory(clone(state)));
  const settings = clone(state.settings);
  const modelSettings = clone(settings.maintenance || {byDeviceRef:{}});
  modelSettings.byDeviceRef ||= {};
  for(const device of state.telemetry?.devices || []) {
    modelSettings.byDeviceRef[device.ref] ||= {};
    for(const type of MAINTENANCE_TYPES) modelSettings.byDeviceRef[device.ref][type] = {leadHours:settings.notifications?.leadHours || 24,...modelSettings.byDeviceRef[device.ref][type]};
  }
  const maintenance = buildMaintenance({ now, telemetry:state.telemetry, maintenanceEvents:state.maintenanceEvents, settings:modelSettings });
  const measurements = effectiveWeights(state);
  const bodyMeasurements=historyWithStatus(state.bodyMeasurements);
  const weightAudit=weightHistoryRecords(state), mapped=reconcileImportedWeights({profiles:state.profiles,measurements:activeMeasurementRecords(weightAudit)}).measurements;
  const baselineRejected=new Set(revalidateCorrectedBaselines(mapped,weightAudit).rejected.map(row=>row.id));
  const weightHistory=historyWithStatus(weightAudit,new Set(measurements.map(row=>row.id))).map(row=>baselineRejected.has(row.id)?{...row,excludedReason:'corrected_baseline_conflict'}:row);
  const bodyTrends=buildBodyTrends({profiles:state.profiles,bodyMeasurements:state.bodyMeasurements,measurements});
  const bathroomTrends=buildBathroomTrends({profiles:state.profiles,telemetry:state.telemetry,now});
  const dietPlans = Object.fromEntries(state.profiles.map(profile=>[profile.id,calculateDietPlan(profile,measurements.filter(m=>m.catId===profile.id),now)]));
  const alerts = (maintenance.cards || []).filter(card=>!card.alertsMuted&&['soon','due','alert'].includes(card.status)).map(card=>({
    key:hash(`${card.deviceRef}:${card.type}:${card.cycleKey || 'initial'}:${card.status}`),
    deviceRef:card.deviceRef,provider:card.provider || state.telemetry?.devices?.find(d=>d.ref===card.deviceRef)?.provider || null,type:card.type,label:card.label,status:card.status,
    deviceName:state.telemetry?.devices?.find(d=>d.ref===card.deviceRef)?.name || 'Device',
    dueAt:card.dueAt,remindAt:card.remindAt,confidence:card.confidence,basis:card.basis,cycleKey:card.cycleKey,
  }));
  const external = env.CATMONITOR_EXTERNAL_MONITOR_ENABLED === 'true';
  // A verified compatibility monitor uses its existing protected deployment
  // through the owner's Vercel connector. It never bypasses the dashboard gate.
  const protectedMonitor = env.CATMONITOR_EXTERNAL_MONITOR_CHANNEL === 'vercel-protected-compatibility';
  const privateConnectionRequired = external && Boolean(env.CATMONITOR_AUTH_ORIGIN) && !protectedMonitor;
  const externalReady = external && !privateConnectionRequired;
  const emailEnabled = settings.notifications?.emailEnabled === true;
  const scheduledRun = state.monitor?.scheduledRefresh?.lastRun;
  const runTimestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
  const scheduledRefresh = scheduledRun ? {
    status:['refreshed','fresh','partial','failed'].includes(scheduledRun.status)?scheduledRun.status:'unknown',
    completedAt:runTimestamp(scheduledRun.completedAt),lastRefreshAt:runTimestamp(scheduledRun.lastRefreshAt),
    providerErrorCount:Number.isInteger(scheduledRun.providerErrorCount)&&scheduledRun.providerErrorCount>=0?scheduledRun.providerErrorCount:null,
  } : null;
  return { ok:true,revision:state.revision,profiles:state.profiles,measurements,bodyMeasurements,weightHistory,bodyTrends,bathroomTrends,maintenanceEvents:state.maintenanceEvents,settings,
    telemetry:state.telemetry,dietPlans,maintenance,alerts,weightSync:state.monitor?.weightSync || null,scheduledRefresh,
    storage:{configured,durable:configured},
    delivery:{mode:settings.notifications?.deliveryMode || 'chatgpt-gmail',configured:externalReady,status:privateConnectionRequired?'private_connection_required':externalReady?(emailEnabled?'scheduled':'email_paused'):'not_configured',
      cadenceMinutes:externalReady?60:null,recipientLabel:'Your connected Gmail account',lastRefreshAt:state.monitor?.lastRefreshAt || null,
      note:privateConnectionRequired?'Email delivery needs a separately authenticated monitor connection. The dashboard and private hourly telemetry refresh remain available.':externalReady?(protectedMonitor?'The authenticated compatibility monitor checks hourly through the owner’s connected account. Email is sent only for eligible alerts; telemetry freshness is checked separately.':'The connected monitor checks hourly. Email is sent only for an eligible alert; a refresh timestamp is not an email-delivery receipt.'):'Connect a scheduled monitor before enabling background email alerts.'},
    checkedAt:new Date(now).toISOString() };
}

export function createCatmonitorService({ store=createStateStore(), collect=collectTelemetry, now=Date.now, env=process.env }={}) {
  async function read({refresh=false}={}) {
    let item=await store.read();
    if(refresh && (!item.state.monitor?.lastRefreshAt || now()-Date.parse(item.state.monitor.lastRefreshAt)>60_000)) {
      const next=await collect({now:now(),budgetMs:40000});
      for(let attempt=0;attempt<3;attempt++) {
        const state=synchronizeProfileBodies(ensureMeasurementHistory(clone(item.state)));
        state.telemetry=mergeTelemetry(state.telemetry,next,{maxEvents:5000,maxObservations:2000,retentionDays:180});
        const synced=syncWeights(state,now());
        state.monitor={...state.monitor,weightSync:synced.stats,lastRefreshAt:new Date(now()).toISOString(),lastSuccessfulRefreshAt:next.errors?.length?state.monitor?.lastSuccessfulRefreshAt || null:new Date(now()).toISOString()};
        try { item=await store.write(state,item.etag);break; }
        catch(error){if(error.code!=='REVISION_CONFLICT'||attempt===2)throw error;item=await store.read();}
      }
    }
    return deriveState(item.state,{now:now(),env,configured:store.configured});
  }
  async function mutate(body) {
    const item=await store.read();
    const state=synchronizeProfileBodies(ensureMeasurementHistory(clone(item.state)));
    const operations=['save_profile','log_weight','log_body_measurement','log_maintenance','save_settings'];
    if(!operations.includes(body.operation)) throw new StateError('INVALID_OPERATION','Choose a supported profile or maintenance action.');
    const requestId=body.requestId;
    if(requestId!==undefined && !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId)) throw new StateError('INVALID_REQUEST_ID','Use a valid request identifier.');
    const signature=hash(JSON.stringify(stable({...body,revision:undefined,requestId:undefined})));
    const prior=requestId && state.recentRequests?.find(r=>r.id===requestId);
    if(prior) {if(prior.signature!==signature)throw new StateError('REQUEST_ID_REUSED','This save identifier belongs to a different change.',409);return deriveState(state,{now:now(),env,configured:store.configured});}
    let value;
    if(body.operation==='save_profile') value=validateProfile(body.profile,now());
    if(body.operation==='log_weight') value=validateWeight(body.measurement,state.profiles,now());
    if(body.operation==='log_body_measurement') value=validateBodyMeasurement(body.bodyMeasurement,state.profiles,now());
    if(body.operation==='log_maintenance') value=validateMaintenanceEvent(body.event,state.telemetry?.devices || [],now());
    if(body.operation==='save_settings') value=validateSettings(body.settings);
    const list=body.operation==='log_weight'?weightHistoryRecords(state):body.operation==='log_body_measurement'?state.bodyMeasurements:body.operation==='log_maintenance'?state.maintenanceEvents:null;
    if(list){const existing=list.find(x=>x.id===value.id);if(existing){if(!sameRecord(existing,value,body.operation==='log_body_measurement'?'body':'other'))throw new StateError('RECORD_ID_REUSED','This record identifier is already in use.',409);return deriveState(state,{now:now(),env,configured:store.configured});}}
    if(!Number.isInteger(body.revision) || body.revision!==state.revision) throw new StateError('REVISION_CONFLICT','The data changed in another session. Reload before saving.',409);
    if(body.operation==='save_profile') {
      if(value.vendorCatRef&&state.profiles.some(p=>p.id!==value.id&&p.vendorCatRef===value.vendorCatRef))throw new StateError('CAT_ALREADY_MAPPED','That vendor cat is already linked to another saved profile.',409);
      const index=state.profiles.findIndex(p=>p.id===value.id), previous=index<0?null:state.profiles[index];
      if(index<0){if(state.profiles.length>=20)throw new StateError('PROFILE_LIMIT','This household supports up to 20 cats.');state.profiles.push(value);}else state.profiles[index]=value;
      appendProfileMeasurement(state,previous,value,now());
      synchronizeProfileBodies(state);
    }
    if(body.operation==='save_profile') {
      // A changed cat binding/unit must take effect before deriving a diet.
      // Retained, confirmed telemetry can rebuild imports under the new mapping.
      syncWeights(state,now());
    }
    if(body.operation==='log_weight') {
      const history=weightHistoryRecords(state);
      assertCorrection(value,history,new Set(effectiveWeights(state).map(row=>row.id)));
      const original=value.supersedesId?history.find(row=>row.id===value.supersedesId):null;
      const archived=original?uniqueRecords(state.weightHistory,[original]):state.weightHistory;
      ensureHistoryCapacity(archived);
      state.weightHistory=[...archived,{...value,recordedAt:new Date(now()).toISOString()}];
      state.measurements=retainMeasurements(activeMeasurementRecords(weightHistoryRecords(state)));
      // Corrected owner baselines must be removed before any device import.
      syncWeights(state,now());
    }
    if(body.operation==='log_body_measurement') {
      assertCorrection(value,state.bodyMeasurements);
      ensureHistoryCapacity(state.bodyMeasurements);
      state.bodyMeasurements.push({...value,recordedAt:new Date(now()).toISOString(),source:'manual',legacy:false});
      synchronizeProfileBodies(state);
    }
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
