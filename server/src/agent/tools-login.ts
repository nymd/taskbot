import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { appendRow } from '../store.js';
import { openLoginWait } from '../login-waits.js';
import type { ToolDef } from './tools.js';

const requestLogin: ToolDef = {
  name: 'request_login',
  description:
    'Ask the user to sign in to a site on your own computer. They get a card with Done and Cancel; until they press one, none of your computer or browser tools run. Your turn ends here.',
  parameters: {
    type: 'object',
    properties: {
      site: { type: 'string', description: 'The site to sign in to, e.g. "x.com"' },
      reason: { type: 'string', description: 'Why you need to be signed in, in a few words' },
    },
    required: ['site', 'reason'],
    additionalProperties: false,
  },
  activity: 'waiting_for_you',
  label: 'Waiting for the user to sign in',
  impl: async (a, ctx) => {
    const site = typeof a.site === 'string' ? a.site.trim() : '';
    const reason = typeof a.reason === 'string' ? a.reason.trim() : '';
    if (!site || site.length > 200) return { output: 'request_login needs a site of 1 to 200 characters.' };
    if (!reason || reason.length > 500) return { output: 'request_login needs a reason of 1 to 500 characters.' };
    const running = db.prepare(`SELECT 1 FROM delegations WHERE user_id=? AND status='running' LIMIT 1`).get(ctx.userId);
    if (running) {
      return {
        output:
          'Not asked: a coding agent is running on the computer, and the user should not type a password while it runs. Tell the user they can wait for it to finish or cancel it, and ask again after that.',
      };
    }
    if (openLoginWait(ctx.userId)) return { output: 'The user is already signing in somewhere else. Wait until they are done, then try again.' };
    const waitId = newId('lw');
    db.prepare('INSERT INTO login_waits(id,user_id,bot_id,site,reason,origin,status,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(waitId, ctx.userId, ctx.botId, site, reason, ctx.origin, 'open', now());
    appendRow(ctx.botId, 'card', { type: 'card', card: 'login', waitId, site, reason, status: 'open' });
    return {
      output: `Asked the user to sign in to ${site} on your screen. Stop here; you will be told when they are done.`,
      endTurn: true,
      summary: 'Waiting for the user to sign in',
    };
  },
};

/** Phase 2 login tool slots; a later phase fills these in. */
export const LOGIN_TOOLS: ToolDef[] = [requestLogin];