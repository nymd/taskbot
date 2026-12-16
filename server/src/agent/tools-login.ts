import type { ToolDef } from './tools.js';

const requestLogin: ToolDef = {
  name: 'request_login',
  description: 'Ask the user to sign in to a site for you (not available yet)',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  activity: 'waiting_for_you',
  label: 'Waiting for the user to sign in',
  impl: async () => ({ output: 'not implemented', summary: 'not implemented' }),
};

/** Phase 2 login tool slots; a later phase fills these in. */
export const LOGIN_TOOLS: ToolDef[] = [requestLogin];
