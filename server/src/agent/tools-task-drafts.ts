import { proposeEmailDraft } from '../task-drafts.js';
import type { ToolDef } from './tools.js';

/** The task-draft tools appended to the agent's tool list; the implementation lives in task-drafts.ts. */
export const TASK_DRAFT_TOOLS: ToolDef[] = [
  {
    name: 'propose_email_draft',
    description:
      "Propose an email for the user to review and send themselves: it appears as a card on the task and nothing is sent until the user presses Send. Works only while working on a task; it replaces the task's existing draft. Never claim an attachment.",
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'array', items: { type: 'string' } },
        cc: { type: 'array', items: { type: 'string' } },
        bcc: { type: 'array', items: { type: 'string' } },
        subject: { type: 'string' },
        body: { type: 'string' },
        account: { type: 'string' },
      },
      required: ['to', 'subject', 'body'],
      additionalProperties: false,
    },
    activity: 'working',
    label: 'Proposing an email draft',
    impl: (a, ctx) => proposeEmailDraft.impl(a, ctx),
  },
];