import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import { env } from './env.js';
import { api } from './routes.js';
import { attachVncRelay } from './vnc.js';
import { initRoutines } from './routines.js';
import { initTriggers } from './triggers.js';
import { initProactive } from './proactive.js';
import { initSubagents } from './agent/subagents.js';
import { initRooms } from './agent/rooms.js';
import { channelsApi, initChannels } from './channels.js';
import { checkinsApi } from './routes-proactive.js';
import { devicesApi } from './devices-routes.js';
import { roomsApi } from './routes-rooms.js';
import { enqueue } from './agent/loop.js';
import { desSelfTest } from './lib/des.js';
import { configApi } from './routes-config.js';
import { desktopFilesApi } from './desktop/files.js';
import { startIdleWatcher } from './idle.js';
import { startMemoryConsolidation } from './agent/memory.js';
import { startConversationTitles } from './conversation-titles.js';
import { meetingsApi, meetingsIngestApi } from './routes-meetings.js';
import { startMeetings } from './meetings/pipeline.js';
import { inboxApi, initInbox } from './inbox.js';
import { pushApi } from './push.js';
import { objectivesApi, initObjectives } from './objectives.js';
import { scannerApi, initScanner } from './scanner.js';
import { sharedMemoryApi } from './shared-memory.js';
import { commitmentsApi, initCommitments } from './commitments.js';
import { deliverablesApi } from './deliverables.js';
import { delegationsApi, initDelegations } from './delegations.js';
import { selfBudgetApi } from './self-budget.js';
import { initLoginWaits, loginWaitsApi } from './login-waits.js';
import { briefingsApi, initBriefings } from './briefings.js';
import { initCalendarWatch } from './calendar-watch.js';
import { initReliability } from './reliability.js';
import { permissionsApi } from './permissions.js';
import { autonomyApi } from './routes-autonomy.js';
import { backfillMeetingIndex } from './meetings/search.js';
import { resumeDirtyDocs } from './meetings/refresh.js';
import { taskDraftsApi, recoverTaskDrafts } from './task-drafts.js';

if (!desSelfTest()) throw new Error('DES self-test failed');
initSubagents();
initRooms();
initChannels();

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
app.route('/api', api);
app.route('/api', configApi);
app.route('/api', meetingsApi);
app.route('/api/desktop-files', desktopFilesApi);

console.log(`[taskbot] computers: ${env.computerProvider === 'orgo' ? 'Orgo' : 'local Docker desktops'}`);
if (!env.composioKey) console.warn('[taskbot] warning: COMPOSIO_API_KEY is empty, so app connections and Google sign-in are off');
if (!env.llmIsXai && !env.searxngUrl) console.warn('[taskbot] warning: SEARXNG_URL is empty, so bots have no web search');

// Serve the built web app in production.
const webDist = path.resolve(new URL('.', import.meta.url).pathname, '../../web/dist');
if (fs.existsSync(webDist)) {
  app.use('/*', serveStatic({ root: path.relative(process.cwd(), webDist) }));
  app.get('*', (c) => c.html(fs.readFileSync(path.join(webDist, 'index.html'), 'utf8')));
}

const server = serve({ fetch: app.fetch, port: env.port, hostname: env.host }, (info) => console.log(`[taskbot] server on http://${env.host}:${info.port} (model ${env.llmModel})`));
attachVncRelay(server as unknown as Server);
if (env.devLogin && !['127.0.0.1', 'localhost', '::1'].includes(env.host)) console.warn(`[taskbot] DEV_LOGIN=1 while listening on ${env.host}: anyone who can reach this port can sign in as any email. Set DEV_LOGIN=0 before exposing the server.`);
// TASKBOT_NO_SCHEDULER=1 for extra dev/test servers sharing a database copy, so routines and triggers don't fire twice.
if (process.env.TASKBOT_NO_SCHEDULER !== '1') {
  initRoutines(enqueue);
  void initTriggers(enqueue);
initProactive(enqueue);
  initLoginWaits();
} else console.log('[taskbot] scheduler disabled (TASKBOT_NO_SCHEDULER=1)');
startIdleWatcher();
startMemoryConsolidation();
startConversationTitles();
if (process.env.TASKBOT_NO_SCHEDULER !== '1') {
  startMeetings();
  initInbox();
  initObjectives();
  initScanner();
  initCommitments();
  initDelegations();
  initBriefings();
  initCalendarWatch();
  initReliability();
  try {
    backfillMeetingIndex();
  } catch (e: any) {
    console.warn(`[meetings] index backfill: ${e?.message ?? e}`);
  }
  try {
    resumeDirtyDocs();
  } catch (e: any) {
    console.warn(`[meetings] doc refresh resume: ${e?.message ?? e}`);
  }
}

recoverTaskDrafts();
