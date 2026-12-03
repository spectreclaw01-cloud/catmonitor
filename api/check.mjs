import { legacyReadRedirect } from '../lib/read-route.mjs';
import { withSession } from '../lib/access.mjs';
export { createHandler } from '../lib/petlibro-read.mjs';
export default withSession(legacyReadRedirect('petlibro'));
