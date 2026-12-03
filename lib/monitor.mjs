import { createHash, randomUUID } from 'node:crypto';
import { createCatmonitorService } from './catmonitor-service.mjs';
import { createStateStore, StateError } from './catmonitor-store.mjs';

export const MONITOR_SCHEDULE_NAME = 'catmonitor-refresh';
const LEASE_MS = 120_000; // Longer than this function's 60-second execution limit.
const HISTORY_LIMIT = 48;
const clone = value => structuredClone(value);
const incomplete = () => new StateError('MONITOR_REFRESH_INCOMPLETE', 'Scheduled telemetry could not be fully refreshed. Saved data has been preserved.', 503);

function runKey(metadata) {
  if (metadata?.name !== MONITOR_SCHEDULE_NAME ||
      typeof metadata.executionId !== 'string' ||
      !metadata.executionId.trim() || metadata.executionId.length > 256) {
    throw new StateError('INVALID_SCHEDULE_RUN', 'This worker requires a CatMonitor schedule run.', 400);
  }
  return createHash('sha256').update(metadata.executionId).digest('hex');
}

function recentRuns(state) {
  const runs = state.monitor?.scheduledRefresh?.recentRuns;
  return Array.isArray(runs) ? runs.slice(-HISTORY_LIMIT) : [];
}

// This worker uses only the service's telemetry read. It never calls its owner
// mutation methods, vendor controls, or an email provider. Conditional writes to
// the existing private state store protect its lease and bounded run receipts.
// The lease coordinates scheduled workers; the existing interactive/ChatGPT
// refresh route retains the service's separate 60-second freshness throttle.
export function createTelemetryMonitor({ store = createStateStore(), service, now = Date.now } = {}) {
  const reader = service || createCatmonitorService({ store, now });

  async function claim(key, owner) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const item = await store.read();
      const runs = recentRuns(item.state);
      const prior = runs.find(run => run.key === key);
      if (prior) return { status: 'duplicate', previousStatus: prior.status };
      const lease = item.state.monitor?.scheduledRefresh?.lease;
      if (lease && Date.parse(lease.expiresAt) > now()) return { status: 'busy' };
      const state = clone(item.state);
      state.monitor = {
        ...state.monitor,
        scheduledRefresh: {
          ...state.monitor?.scheduledRefresh,
          lease: { owner, key, expiresAt: new Date(now() + LEASE_MS).toISOString() },
          recentRuns: runs,
        },
      };
      try {
        await store.write(state, item.etag);
        return { status: 'claimed', previousRefreshAt: item.state.monitor?.lastRefreshAt || null };
      } catch (error) {
        if (error.code !== 'REVISION_CONFLICT' || attempt === 2) throw error;
      }
    }
  }

  async function finish(key, owner, outcome) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const item = await store.read();
      if (item.state.monitor?.scheduledRefresh?.lease?.owner !== owner) {
        throw new StateError('MONITOR_LEASE_LOST', 'The scheduled refresh lease could not be verified.', 503);
      }
      const state = clone(item.state);
      const receipt = { key, ...outcome, completedAt: new Date(now()).toISOString() };
      state.monitor.scheduledRefresh = {
        ...state.monitor.scheduledRefresh,
        lease: null,
        lastRun: receipt,
        recentRuns: [...recentRuns(state).filter(run => run.key !== key), receipt].slice(-HISTORY_LIMIT),
      };
      try {
        await store.write(state, item.etag);
        return;
      } catch (error) {
        if (error.code !== 'REVISION_CONFLICT' || attempt === 2) throw error;
      }
    }
  }

  async function run(metadata) {
    const key = runKey(metadata), owner = randomUUID();
    const acquired = await claim(key, owner);
    if (acquired.status !== 'claimed') {
      if (['failed', 'partial'].includes(acquired.previousStatus)) throw incomplete();
      return { status: acquired.status };
    }

    let outcome;
    try {
      const result = await reader.read({ refresh: true });
      if (result?.ok !== true) throw new Error('Refresh did not complete.');
      const providerErrorCount = Array.isArray(result.telemetry?.errors) ? result.telemetry.errors.length : 0;
      const lastRefreshAt = result.delivery?.lastRefreshAt || null;
      outcome = {
        status: providerErrorCount ? 'partial' : lastRefreshAt === acquired.previousRefreshAt ? 'fresh' : 'refreshed',
        lastRefreshAt,
        providerErrorCount,
      };
    } catch {
      // Do not persist or log raw vendor errors, credentials, or profile data.
      outcome = { status: 'failed', lastRefreshAt: null, providerErrorCount: null };
    }
    await finish(key, owner, outcome);
    if (outcome.status === 'failed' || outcome.status === 'partial') {
      throw incomplete();
    }
    return outcome;
  }

  return { run };
}
