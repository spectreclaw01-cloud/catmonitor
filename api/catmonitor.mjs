import { createCatmonitorService } from '../lib/catmonitor-service.mjs';
import { StateError } from '../lib/catmonitor-store.mjs';
import { withSession } from '../lib/access.mjs';

export function createHandler({service=createCatmonitorService()}={}) {
  return async (req,res)=>{
    res.setHeader('Cache-Control','private, no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Vary','Cookie, Origin');
    try {
      if(req.method==='GET') {
        const query=new URL(req.url,'https://catmonitor.local').searchParams;
        const data=await service.read({refresh:query.get('refresh')==='1'});
        if(query.get('view')==='alerts')return res.status(200).json({ok:true,revision:data.revision,alerts:data.alerts,preferences:data.settings.notifications,delivery:data.delivery,coverage:data.telemetry.coverage,errors:data.telemetry.errors,checkedAt:data.checkedAt});
        return res.status(200).json(data);
      }
      if(req.method!=='POST'){res.setHeader('Allow','GET, POST');return res.status(405).json({ok:false,error:{code:'METHOD_NOT_ALLOWED',message:'Use GET to read data and POST to save a change.'}});}
      let origin;try{origin=new URL(req.headers?.origin);}catch{throw new StateError('ORIGIN_REQUIRED','Save changes from the CatMonitor dashboard.',403);}
      if(origin.host.toLowerCase()!==String(req.headers?.host||'').toLowerCase() || !['https:','http:'].includes(origin.protocol) || (origin.protocol==='http:'&&!['localhost','127.0.0.1','[::1]'].includes(origin.hostname)) || (req.headers?.['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin'))throw new StateError('ORIGIN_MISMATCH','Save changes from the CatMonitor dashboard.',403);
      if(req.headers?.['x-catmonitor-action']!=='1')throw new StateError('ACTION_HEADER_REQUIRED','Use the CatMonitor save controls.',403);
      if(!/^application\/json(?:\s*;|$)/i.test(req.headers?.['content-type']||''))throw new StateError('JSON_REQUIRED','Use a JSON request.',415);
      let body=req.body;if(Buffer.isBuffer(body))body=body.toString('utf8');if(typeof body==='string'){if(Buffer.byteLength(body)>64_000)throw new StateError('BODY_TOO_LARGE','This save request is too large.',413);try{body=JSON.parse(body);}catch{throw new StateError('INVALID_JSON','The save request is invalid.');}}
      if(!body||typeof body!=='object'||Array.isArray(body)||Buffer.byteLength(JSON.stringify(body))>64_000)throw new StateError('INVALID_BODY','The save request is invalid.');
      const allowed=['operation','revision','requestId','profile','measurement','bodyMeasurement','event','settings'];if(Object.keys(body).some(k=>!allowed.includes(k)))throw new StateError('UNKNOWN_FIELD','The save request contains an unsupported field.');
      return res.status(200).json(await service.mutate(body));
    } catch(error) {
      const known=error instanceof StateError;return res.status(known?error.status:503).json({ok:false,error:{code:known?error.code:'CATMONITOR_UNAVAILABLE',message:known?error.message:'CatMonitor data could not be loaded. Existing device schedules have not been changed.'}});
    }
  };
}
export default withSession(createHandler());
