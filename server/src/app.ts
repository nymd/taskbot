import { Hono } from 'hono';
import { env } from './env.js';
import { api } from './routes.js';
import { checkinsApi } from './routes-proactive.js';
import { devicesApi } from './devices-routes.js';
import { roomsApi } from './routes-rooms.js';
import { configApi } from './routes-config.js';
import { desktopFilesApi } from './desktop/files.js';
import { meetingsApi, meetingsIngestApi } from './routes-meetings.js';
import { inboxApi } from './inbox.js';
import { pushApi } from './push.js';
import { objectivesApi } from './objectives.js';
import { scannerApi } from './scanner.js';
import { sharedMemoryApi } from './shared-memory.js';
import { commitmentsApi } from './commitments.js';
import { deliverablesApi } from './deliverables.js';
import { delegationsApi } from './delegations.js';
import { selfBudgetApi } from './self-budget.js';
import { loginWaitsApi } from './login-waits.js';
import { briefingsApi } from './briefings.js';
import { permissionsApi } from './permissions.js';
import { autonomyApi } from './routes-autonomy.js';
import { taskDraftsApi } from './task-drafts.js';
import { channelsApi } from './channels.js';
import { filesApi } from './files/api.js';
import { missedApi } from './missed.js';
import { dayPlanApi } from './day-plan.js';
import { taskPlanApi } from './task-plan.js';
import { reviewApi } from './review.js';
import { searchApi } from './search.js';

/** The API app: the health endpoint and every router, in the order index.ts serves them.
 *  Side-effect free (no serve, no schedulers) so tests can build it directly. */
export function createApp(): Hono {
  const app = new Hono();
  app.get('/api/health', (c) => c.json({ ok: true, model: env.llmModel }));
  app.route('/api/checkins', checkinsApi);
  app.route('/api/rooms', roomsApi);
  app.route('/api/meetings-ingest', meetingsIngestApi);
  app.route('/api/inbox', inboxApi);
  app.route('/api/push', pushApi);
  app.route('/api/objectives', objectivesApi);
  app.route('/api/scanner', scannerApi);
  app.route('/api/shared-memory', sharedMemoryApi);
  app.route('/api/commitments', commitmentsApi);
  app.route('/api/deliverables', deliverablesApi);
  app.route('/api/login-waits', loginWaitsApi);
  app.route('/api/delegations', delegationsApi);
  app.route('/api/autonomy-budget', selfBudgetApi);
  app.route('/api/briefings', briefingsApi);
  app.route('/api/autonomy', autonomyApi);
  app.route('/api/permissions', permissionsApi);
  app.route('/api', taskDraftsApi);
  // Before the /api catch-all: routes.ts would otherwise 401 pairing requests behind its session guard.
  app.route('/api/devices', devicesApi);
  app.route('/api/channels', channelsApi);
  // Wave 2 routers: before the /api catch-all below, which would otherwise answer them first.
  app.route('/api/files', filesApi);
  app.route('/api/missed', missedApi);
  app.route('/api/day-plan', dayPlanApi);
  app.route('/api/task-plan', taskPlanApi);
  app.route('/api/review', reviewApi);
  app.route('/api/search', searchApi);
  app.route('/api', api);
  app.route('/api', configApi);
  app.route('/api', meetingsApi);
  app.route('/api/desktop-files', desktopFilesApi);
  return app;
}