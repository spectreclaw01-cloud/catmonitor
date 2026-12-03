import { handleSchedule } from '@vercel/schedules';
import { createTelemetryMonitor } from '../lib/monitor.mjs';

export function createHandler({ monitor = createTelemetryMonitor() } = {}) {
  return handleSchedule(metadata => monitor.run(metadata));
}

// schedule/v1beta is this function's only trigger; there is no public URL.
export const POST = createHandler();
