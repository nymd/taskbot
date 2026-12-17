import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import { env } from './env.js';
import { createApp } from './app.js';
import { attachVncRelay } from './vnc.js';
import { initRoutines } from './routines.js';
import { startMissedWork } from './missed.js';
import { initTriggers } from './triggers.js';
import { initProactive } from './proactive.js';
import { initSubagents } from './agent/subagents.js';
import { initRooms } from './agent/rooms.js';
import { initChannels } from './channels.js';
import { enqueue } from './agent/loop.js';
import { desSelfTest } from './lib/des.js';
import { startIdleWatcher } from './idle.js';
import { startMemoryConsolidation } from './agent/memory.js';
import { startConversationTitles } from './conversation-titles.js';
import { startMeetings } from './meetings/pipeline.js';
import { initInbox } from './inbox.js';
import { initObjectives } from './objectives.js';
import { initScanner } from './scanner.js';
import { initCommitments } from './commitments.js';
import { initDelegations } from './delegations.js';
import { initLoginWaits } from './login-waits.js';
import { initBriefings } from './briefings.js';
import { initCalendarWatch } from './calendar-watch.js';
import { initReliability } from './reliability.js';
import { backfillMeetingIndex } from './meetings/search.js';
import { resumeDirtyDocs } from './meetings/refresh.js';
import { recoverTaskDrafts } from './task-drafts.js';
import { startFileCleanup } from './files/store.js';
import { startExtractionJobs } from './files/jobs.js';

if (!desSelfTest()) throw new Error('DES self-test failed');
initSubagents();
initRooms();
initChannels();

const app = createApp();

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
  startMissedWork();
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
  startFileCleanup();
  startExtractionJobs();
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
