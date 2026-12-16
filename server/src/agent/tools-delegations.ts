import type { ToolDef } from './tools.js';

const delegateCodingTask: ToolDef = {
  name: 'delegate_coding_task',
  description: 'Delegate a coding task to run on its own (not available yet)',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  activity: 'working',
  label: 'Delegating a task',
  impl: async () => ({ output: 'not implemented', summary: 'not implemented' }),
};

/** Phase 2 delegation tool slots; a later phase fills these in. */
export const DELEGATION_TOOLS: ToolDef[] = [delegateCodingTask];
