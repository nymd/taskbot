import type { ToolDef } from './tools.js';

const saveDeliverable: ToolDef = {
  name: 'save_deliverable',
  description: 'Save a document the user can keep and edit (not available yet)',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  activity: 'working',
  label: 'Saving a document',
  impl: async () => ({ output: 'not implemented', summary: 'not implemented' }),
};

const readDeliverable: ToolDef = {
  name: 'read_deliverable',
  description: 'Read a document the user keeps (not available yet)',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  activity: 'working',
  label: 'Reading a document',
  impl: async () => ({ output: 'not implemented', summary: 'not implemented' }),
};

const listDeliverables: ToolDef = {
  name: 'list_deliverables',
  description: 'List the documents the user keeps (not available yet)',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  activity: 'working',
  label: 'Listing documents',
  impl: async () => ({ output: 'not implemented', summary: 'not implemented' }),
};

/** Phase 2 deliverable tool slots; a later phase fills these in. */
export const DELIVERABLE_TOOLS: ToolDef[] = [saveDeliverable, readDeliverable, listDeliverables];
