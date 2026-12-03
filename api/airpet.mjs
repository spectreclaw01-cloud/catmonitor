import { legacyReadRedirect } from '../lib/read-route.mjs';
import { withSession } from '../lib/access.mjs';
export default withSession(legacyReadRedirect('airpet'));
