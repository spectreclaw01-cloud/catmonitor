import { StateError, newId } from './catmonitor-store.mjs';

const own = (o, k) => Object.hasOwn(o, k);
export const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const ID = /^[a-zA-Z0-9_-]{1,80}$/;
const REF = /^[a-f0-9]{16,64}$/;
function fail(message) { throw new StateError('INVALID_INPUT', message); }
function obj(value, label) { if (!isObject(value)) fail(`${label} must be an object.`); return value; }
function keys(value, allowed, label) { obj(value, label); for (const k of Object.keys(value)) if (!allowed.includes(k)) fail(`${label} contains an unsupported field: ${k}.`); }
function str(value, label, max = 160) { if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) fail(`${label} is invalid.`); return value.trim(); }
function num(value, label, min, max, integer = false) { if (value === null || value === undefined || value === '') return null; if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) fail(`${label} must be ${integer ? 'a whole number' : 'a number'} from ${min} to ${max}.`); return value; }
function bool(value, label) { if (value !== undefined && value !== null && typeof value !== 'boolean') fail(`${label} must be on or off.`); return value ?? null; }
function foodUrl(value, label) { const clean=str(value,label,600); let parsed; try { parsed=new URL(clean); } catch { fail(`${label} must be an HTTPS product page.`); } if(parsed.protocol!=='https:'||parsed.username||parsed.password)fail(`${label} must be an HTTPS product page without credentials.`);return clean; }
function choice(value, allowed, label) { if (value === undefined || value === null || value === '') return null; if (!allowed.includes(value)) fail(`${label} is invalid.`); return value; }
export function date(value, label, now = Date.now(), future = false) {
  const parts = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/.exec(value);
  if (!parts) fail(`${label} must be an ISO date or a date-time with a timezone.`);
  const year = Number(parts[1]), month = Number(parts[2]), day = Number(parts[3]);
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  calendar.setUTCHours(0, 0, 0, 0);
  const offset = parts[7] && parts[7] !== 'Z' ? parts[7].slice(1).split(':').map(Number) : null;
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day ||
      (parts[4] !== undefined && (Number(parts[4]) > 23 || Number(parts[5]) > 59 || Number(parts[6] ?? 0) > 59)) ||
      (offset && (offset[0] > 23 || offset[1] > 59))) fail(`${label} must contain a valid calendar date and time.`);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || (!future && parsed > now + 5 * 60_000)) fail(`${label} must be a valid date that is not in the future.`);
  return new Date(parsed).toISOString();
}
function id(value, label) { if (typeof value !== 'string' || !ID.test(value)) fail(`${label} is invalid.`); return value; }
function optionalNumbers(source, bounds, label) { const out = {}; for (const [key, [min, max, integer]] of Object.entries(bounds)) if (own(source, key)) out[key] = num(source[key], `${label} ${key}`, min, max, integer); return out; }

export function validateProfile(input, now = Date.now()) {
  const allowed = ['id','name','ageMonths','neutered','activity','bcs','muscleCondition','goal','targetWeightKg','health','veterinarian','food','calibration','intake','meals','diet','displayUnits','body','weightReference','vendorCatRef','feederRef','deviceWeightUnit','syncLitterWeights'];
  keys(input, allowed, 'Cat profile');
  const p = { id: input.id ? id(input.id, 'Cat ID') : newId(), name: str(input.name, 'Cat name', 80) };
  if (!p.name) fail('Enter the cat’s name.');
  Object.assign(p, optionalNumbers(input, { ageMonths: [0,400], bcs: [1,9,true], targetWeightKg: [0.5,30] }, 'Profile'));
  if (own(input,'neutered')) p.neutered = bool(input.neutered,'Neutered');
  if (own(input,'activity')) p.activity = choice(input.activity,['low','moderate','high','inactive','typical','active'],'Activity');
  if (own(input,'goal')) p.goal = choice(input.goal,['maintain','weight_loss','lose','loss','weight_gain','gain'],'Goal');
  if (own(input,'muscleCondition')) p.muscleCondition = choice(input.muscleCondition,['normal','mild_loss','moderate_loss','severe_loss'],'Muscle condition');
  for (const k of ['vendorCatRef','feederRef']) if (input[k]) { if (!REF.test(input[k])) fail(`${k} must be a current device/profile reference.`); p[k] = input[k]; }
  if(own(input,'deviceWeightUnit'))p.deviceWeightUnit=choice(input.deviceWeightUnit,['kg','g','lb'],'Machine weight unit');
  if(own(input,'syncLitterWeights'))p.syncLitterWeights=bool(input.syncLitterWeights,'Import litter-box weights');
  if(p.syncLitterWeights&&(!p.vendorCatRef||!p.deviceWeightUnit))fail('Select the vendor cat and confirm the machine’s weight unit before enabling weight imports.');
  if (input.displayUnits) { keys(input.displayUnits,['weight','length'],'Display units'); p.displayUnits = { weight: choice(input.displayUnits.weight,['kg','lb'],'Weight units') || 'kg', length: choice(input.displayUnits.length,['cm','in'],'Length units') || 'cm' }; }
  if (input.body) { keys(input.body,['chestCm','abdomenCm','bodyLengthCm','hindlimbCm','measuredAt','notes'],'Body dimensions'); p.body = optionalNumbers(input.body,{chestCm:[1,150],abdomenCm:[1,180],bodyLengthCm:[1,150],hindlimbCm:[1,80]},'Body'); if (input.body.measuredAt) p.body.measuredAt = date(input.body.measuredAt,'Body measurement date',now); if (input.body.notes) p.body.notes = str(input.body.notes,'Body notes',500); }
  if(input.weightReference!==undefined&&input.weightReference!==null){
    const reference=input.weightReference;keys(reference,['value','unit','reportedOn','source','notes'],'Weight reference');
    const value=num(reference.value,'Reference weight',0.1,100),unit=choice(reference.unit,['kg','lb'],'Reference weight unit'),source=choice(reference.source,['owner_screenshot'],'Reference weight source');
    if(value===null||!unit||!source)fail('A weight reference needs its value, explicit unit, and source.');
    p.weightReference={value,unit,source};
    if(reference.reportedOn!==undefined&&reference.reportedOn!==null&&reference.reportedOn!==''){
      if(typeof reference.reportedOn!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(reference.reportedOn))fail('Use a date without a time for the weight reference.');
      date(reference.reportedOn,'Weight reference report date',now);
      p.weightReference.reportedOn=reference.reportedOn;
    }
    if(own(reference,'notes'))p.weightReference.notes=str(reference.notes,'Weight reference notes',500);
  }
  if (input.health) { keys(input.health,['medicalHistory','urinaryHistory','reducedAppetite','pregnantOrLactating','notes'],'Health'); p.health = {}; for (const k of ['medicalHistory','urinaryHistory','reducedAppetite','pregnantOrLactating']) if (own(input.health,k)) p.health[k]=bool(input.health[k],k); if (input.health.notes) p.health.notes=str(input.health.notes,'Health notes',1000); }
  if (input.veterinarian) { keys(input.veterinarian,['dailyKcal','targetWeightKg','minDailyKcal','allowTrendAdjustment'],'Veterinary plan'); p.veterinarian=optionalNumbers(input.veterinarian,{dailyKcal:[20,1500],targetWeightKg:[0.5,30],minDailyKcal:[20,1500]},'Veterinary plan'); if (own(input.veterinarian,'allowTrendAdjustment')) p.veterinarian.allowTrendAdjustment=bool(input.veterinarian.allowTrendAdjustment,'Trend adjustment'); if (p.veterinarian.dailyKcal && p.veterinarian.minDailyKcal > p.veterinarian.dailyKcal) fail('The minimum daily calories cannot exceed the prescribed daily calories.'); }
  if (input.food) {
    keys(input.food,['dryKcalPerGram','wetKcalPerDay','treatsKcalPerDay','therapeuticWeightLoss','dryName','wetName','drySourceUrl','wetSourceUrl','wetCanGrams','wetKcalPerCan','wetCansPerDay','wetWindowStart','wetWindowEnd'],'Food');
    p.food=optionalNumbers(input.food,{dryKcalPerGram:[0.1,10],wetKcalPerDay:[0,1500],treatsKcalPerDay:[0,500],wetCanGrams:[1,1000],wetKcalPerCan:[1,2000],wetCansPerDay:[0,20]},'Food');
    for(const key of ['dryName','wetName'])if(input.food[key])p.food[key]=str(input.food[key],key,200);
    for(const key of ['drySourceUrl','wetSourceUrl'])if(input.food[key])p.food[key]=foodUrl(input.food[key],key);
    for(const key of ['wetWindowStart','wetWindowEnd'])if(input.food[key]){if(typeof input.food[key]!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.food[key]))fail('Use wet-meal times in HH:mm format.');p.food[key]=input.food[key];}
    if(p.food.wetKcalPerCan!=null&&p.food.wetCansPerDay!=null){const total=Math.round(p.food.wetKcalPerCan*p.food.wetCansPerDay*1000)/1000;if(total>1500)fail('The recorded wet food exceeds 1,500 kcal/day. Check the label and serving.');p.food.wetKcalPerDay=total;}
    if (own(input.food,'therapeuticWeightLoss')) p.food.therapeuticWeightLoss=bool(input.food.therapeuticWeightLoss,'Therapeutic food');
  }
  if (input.calibration) { keys(input.calibration,['gramsPerPortion','samples'],'Portion calibration'); p.calibration=optionalNumbers(input.calibration,{gramsPerPortion:[0.1,100]},'Calibration'); if (input.calibration.samples) { if (!Array.isArray(input.calibration.samples) || input.calibration.samples.length>30) fail('Provide at most 30 calibration samples.'); p.calibration.samples=input.calibration.samples.map(s=>{keys(s,['portions','grams','at'],'Calibration sample');return {portions:num(s.portions,'Sample portions',1,48,true),grams:num(s.grams,'Sample grams',0.1,4800),at:date(s.at,'Sample date',now)};}); } }
  if (input.intake) { keys(input.intake,['dailyKcal','since','changedAt'],'Current intake'); p.intake=optionalNumbers(input.intake,{dailyKcal:[20,1500]},'Intake'); for(const k of ['since','changedAt']) if(input.intake[k]) p.intake[k]=date(input.intake[k],k,now); }
  if (input.diet!==undefined&&input.diet!==null) { keys(input.diet,['mode'],'Diet preferences'); p.diet={}; if(own(input.diet,'mode'))p.diet.mode=choice(input.diet.mode,['hold','gentle','standard','clinician'],'Diet mode'); }
  if (input.meals) {
    keys(input.meals,['count','times','maxPortionsPerMeal','timingMode','windowStart','windowEnd','distribution'],'Meals');
    p.meals=optionalNumbers(input.meals,{count:[1,10,true],maxPortionsPerMeal:[1,48,true]},'Meals');
    if(own(input.meals,'times')) { if(!Array.isArray(input.meals.times)||input.meals.times.length>10||input.meals.times.some(t=>typeof t!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(t))||new Set(input.meals.times).size!==input.meals.times.length) fail('Use up to 10 distinct meal times in HH:mm format.'); p.meals.times=[...input.meals.times]; }
    if(own(input.meals,'timingMode'))p.meals.timingMode=choice(input.meals.timingMode,['evenly_spaced','window','custom'],'Meal timing');
    if(own(input.meals,'distribution'))p.meals.distribution=choice(input.meals.distribution,['even','earlier','later'],'Meal distribution');
    for(const key of ['windowStart','windowEnd']) if(input.meals[key]!==undefined && input.meals[key]!==null && input.meals[key]!=='') { if(typeof input.meals[key]!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.meals[key]))fail('Use meal-window times in HH:mm format.');p.meals[key]=input.meals[key]; }
    if(p.meals.timingMode==='window'&&(!p.meals.windowStart||!p.meals.windowEnd||p.meals.windowStart===p.meals.windowEnd))fail('Choose two different times for the feeding window.');
    if(p.meals.timingMode==='custom'&&!p.meals.times?.length)fail('Enter at least one custom meal time.');
  }
  return p;
}

export function validateWeight(input, profiles, now = Date.now()) {
  keys(input,['id','catId','weightKg','measuredAt','source','notes','supersedesId'],'Weight reading');
  const catId=id(input.catId,'Cat ID'); if(!profiles.some(p=>p.id===catId)) fail('Save the cat profile before adding a weight.');
  const weightKg=num(input.weightKg,'Weight',0.2,30); if(weightKg===null) fail('Enter the measured weight.');
  return {id:input.id?id(input.id,'Weight ID'):newId(),catId,weightKg,measuredAt:date(input.measuredAt,'Weighing date',now),source:choice(input.source,['manual','scale'],'Weight source')||'manual',...(input.notes?{notes:str(input.notes,'Weight notes',500)}:{}),...(input.supersedesId!==undefined?{supersedesId:correctionId(input.supersedesId)}:{})};
}

function correctionId(value) {
  // A retained machine reading can use a longer provider-derived event ID.
  if(typeof value!=='string'||!/^[a-zA-Z0-9_-]{1,180}$/.test(value))fail('The measurement to correct is invalid.');
  return value;
}

export function validateBodyMeasurement(input, profiles, now = Date.now()) {
  keys(input,['id','catId','measuredAt','chestCm','abdomenCm','bodyLengthCm','hindlimbCm','bcs','notes','supersedesId'],'Body measurement');
  const catId=id(input.catId,'Cat ID');if(!profiles.some(p=>p.id===catId))fail('Save the cat profile before adding measurements.');
  const values=optionalNumbers(input,{chestCm:[1,150],abdomenCm:[1,180],bodyLengthCm:[1,150],hindlimbCm:[1,80],bcs:[1,9,true]},'Measurement');
  for(const key of Object.keys(values))if(values[key]===null)delete values[key];
  if(!Object.keys(values).length)fail('Enter at least one body dimension or body-condition score.');
  return {id:input.id?id(input.id,'Measurement ID'):newId(),catId,measuredAt:date(input.measuredAt,'Body measurement date',now),...values,
    ...(input.notes?{notes:str(input.notes,'Measurement notes',500)}:{}),...(input.supersedesId!==undefined?{supersedesId:correctionId(input.supersedesId)}:{})};
}

export const MAINTENANCE_TYPES=['food_refill','waste_empty','feeder_clean','litter_clean','litter_change','deodorant_replace','desiccant_replace'];
export function validateMaintenanceEvent(input, devices, now = Date.now()) {
  keys(input,['id','deviceRef','type','at','details'],'Maintenance record');
  if(!REF.test(input.deviceRef||'')||!devices.some(d=>d.ref===input.deviceRef)) fail('Choose a currently known device.');
  const type=choice(input.type,MAINTENANCE_TYPES,'Maintenance type'); if(!type) fail('Choose a maintenance action.');
  const event={id:input.id?id(input.id,'Maintenance ID'):newId(),deviceRef:input.deviceRef,type,at:date(input.at,'Maintenance date',now),details:{}};
  if(input.details){ keys(input.details,['remainingGrams','addedGrams','filledToCapacity','wasLow','wasFull','notes'],'Maintenance details');Object.assign(event.details,optionalNumbers(input.details,{remainingGrams:[0,20000],addedGrams:[0,20000]},'Food'));for(const k of ['filledToCapacity','wasLow','wasFull']) if(own(input.details,k))event.details[k]=bool(input.details[k],k);if(input.details.notes)event.details.notes=str(input.details.notes,'Maintenance notes',500);}
  return event;
}

export function validateSettings(input) {
  keys(input,['timezone','notifications','maintenance'],'Settings'); const result={};
  if(input.timezone){try{new Intl.DateTimeFormat('en-US',{timeZone:input.timezone});}catch{fail('Choose a valid timezone.');}result.timezone=input.timezone;}
  if(input.notifications){const n=input.notifications;keys(n,['inAppEnabled','emailEnabled','email','leadHours','deliveryMode'],'Notifications');result.notifications={};for(const k of ['inAppEnabled','emailEnabled'])if(own(n,k))result.notifications[k]=bool(n[k],k);if(own(n,'leadHours'))result.notifications.leadHours=num(n.leadHours,'Advance notice hours',1,168);if(n.deliveryMode)result.notifications.deliveryMode=choice(n.deliveryMode,['chatgpt-gmail','dashboard'],'Delivery mode');if(n.email){const email=str(n.email,'Email',254);if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))fail('Enter a valid email.');result.notifications.email=email;}}
  if(input.maintenance){keys(input.maintenance,['byDeviceRef'],'Maintenance settings');obj(input.maintenance.byDeviceRef,'Device settings');result.maintenance={byDeviceRef:{}};if(Object.keys(input.maintenance.byDeviceRef).length>50)fail('Too many devices.');for(const[ref,types]of Object.entries(input.maintenance.byDeviceRef)){if(!REF.test(ref))fail('Invalid maintenance device reference.');keys(types,MAINTENANCE_TYPES,'Maintenance type');const out={};for(const[type,config]of Object.entries(types)){keys(config,['intervalDays','leadHours','gramsPerPortion','capacityGrams','remainingGrams','remainingAt','reserveGrams','earlyCount','earlyFraction','alertsMuted'],'Maintenance forecast');out[type]=optionalNumbers(config,{intervalDays:[0.25,730],leadHours:[1,168],gramsPerPortion:[0.1,100],capacityGrams:[1,20000],remainingGrams:[0,20000],reserveGrams:[0,20000],earlyCount:[1,5000,true],earlyFraction:[0.05,0.99]},'Forecast');if(own(config,'alertsMuted')){if(typeof config.alertsMuted!=='boolean')fail('Maintenance alerts must be on or off.');out[type].alertsMuted=config.alertsMuted;}if(config.remainingAt)out[type].remainingAt=date(config.remainingAt,'Food amount date');if(out[type].capacityGrams&&out[type].remainingGrams>out[type].capacityGrams)fail('Food remaining cannot exceed hopper capacity.');}result.maintenance.byDeviceRef[ref]=out;}}
  return result;
}
