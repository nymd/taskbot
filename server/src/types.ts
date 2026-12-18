// Shared API contract between server and web (web imports these as types only).

export type AvatarShape =
  | 'blob' | 'pebble' | 'bean' | 'egg' | 'squircle' | 'tablet' | 'capsule' | 'cylinder' | 'hex'
  | 'gem' | 'crystal' | 'wedge' | 'shield' | 'dome' | 'arch' | 'cloud' | 'teardrop' | 'leaf'
  | 'square' | 'sparkle' | 'clover' | 'flower' | 'heart' | 'house' | 'star';

export type AvatarColor =
  | 'black' | 'brown' | 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'violet' | 'magenta' | 'gray';

export interface User { id: string; email: string; name: string; avatarUrl: string | null }

export interface Bot {
  id: string;
  name: string;
  label: string;
  description: string;
  instructions: string;
  avatarShape: AvatarShape;
  avatarColor: AvatarColor;
  mode: 'personal' | 'teammate';
  isPrimary: boolean;
  /** 'room' = group chat (members answer instead of the bot itself). */
  kind?: 'agent' | 'room';
  pinned: boolean;
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  /** Voice chat settings: xAI voice id, speed multiplier (0.7–1.5), BCP-47 language or 'auto'. */
  voice: string;
  voiceSpeed: number;
  voiceLanguage: string;
  generation: number;
  unread: number;
  lastPreview: string | null;
  lastActivityAt: number;
  createdAt: number;
}

/** A transcript row. `seq` orders rows; `updatedSeq` is a per-bot revision counter (rows are rewritten while streaming). */
export interface Row {
  botId: string;
  generation: number;
  seq: number;
  updatedSeq: number;
  kind: RowKind;
  body: RowBody;
  createdAt: number;
}

export type RowKind = 'message' | 'tool-call' | 'card' | 'event' | 'notice';

export type RowBody =
  | MessageBody
  | ToolCallBody
  | CardBody
  | EventBody
  | NoticeBody;

export interface MessageBody {
  type: 'message';
  role: 'user' | 'assistant';
  text: string;
  streaming?: boolean;
  /** Set when a message came from another bot, a routine or a voice call rather than the user typing. */
  from?: { kind: 'bot' | 'routine' | 'voice'; id: string; name: string };
  citations?: { url: string; title?: string }[];
  /** Origin of the turn that wrote this message row; `self` marks taskbot's own work. */
  origin?: 'user' | 'routine' | 'self';
  attachments?: Attachment[];
}

export interface ToolCallBody {
  type: 'tool-call';
  callId: string;
  name: string;
  /** Human phrase, e.g. "Clicking on screen". */
  label: string;
  status: 'running' | 'done' | 'error' | 'awaiting-approval' | 'denied';
  args?: unknown;
  summary?: string;
  /** Data URL thumbnail for computer actions. */
  screenshot?: string;
  /** Origin of the turn that created this tool-call row; `self` marks taskbot's own work. */
  origin?: 'user' | 'routine' | 'self';
}

export type CardBody =
  | {
      type: 'card';
      card: 'approval';
      approvalId: string;
      title: string;
      detail: string;
      tool: string;
      toolkit?: string;
      toolkitName?: string;
      logo?: string;
      args: unknown;
      status: 'pending' | 'allowed' | 'always' | 'denied' | 'expired';
      /** Every policy key an "always" grant would store; present only when the approval covers more than one tool. */
      keys?: string[];
      /** The label "Always allow" offers, ready to render: names the tool and account the grant stores. Present when the card names a single tool. */
      alwaysLabel?: string;
      /** True when the detail was cut at MAX_APPROVAL_DETAIL: the request is longer than the card shows. */
      truncated?: boolean;
      /** Origin of the turn that created the card; rendering only, never the basis of a decision. */
      origin?: 'user' | 'routine' | 'self';
    }
  | {
      type: 'card';
      card: 'question';
      question: string;
      options: string[];
      status: 'pending' | 'answered' | 'dismissed';
      answer?: string;
      /** Origin of the turn that created the card; an answer continues that origin. */
      origin?: 'user' | 'routine' | 'self';
      /** Task step ids this question blocks; present means the card does not end the turn. */
      blocks?: string[];
    }
  | {
      type: 'card';
      card: 'connect';
      toolkit: string;
      toolkitName: string;
      logo?: string;
      alias?: string;
      reason: string;
      status: 'pending' | 'connected' | 'skipped';
      /** Origin of the turn that created the card; the connect continuation keeps that origin. */
      origin?: 'user' | 'routine' | 'self';
    }
  | {
      type: 'card';
      card: 'draft';
      channel: 'email' | 'slack' | 'message';
      to: string;
      subject?: string;
      text: string;
      approvalId: string;
      status: 'pending' | 'sent' | 'discarded';
    }
  | {
      type: 'card';
      card: 'login';
      waitId: string;
      site: string;
      reason: string;
      status: 'open' | 'done' | 'cancelled';
    };

export interface EventBody {
  type: 'event';
  event: 'routine-created' | 'routine-updated' | 'routine-run' | 'task-changed' | 'bot-message' | 'conversation-cleared' | 'computer' | 'voice-call' | 'meeting';
  text: string;
  ref?: string;
  /** voice-call only: the call record (set on the end-of-call row). */
  call?: VoiceCallRecord;
}

export interface VoiceCallRecord {
  id: string;
  phase: 'started' | 'ended';
  durationMs?: number;
  summary?: string;
  transcript?: { role: 'user' | 'assistant'; text: string }[];
  tasks?: string[];
}

export interface VoiceOption { id: string; name: string; gender?: string }

export interface NoticeBody { type: 'notice'; text: string; tone?: 'info' | 'warn' | 'error' }

export type ActivityKind =
  | 'thinking' | 'working' | 'searching_web' | 'reading_web' | 'browsing_web' | 'on_its_computer'
  | 'running_commands' | 'waiting_on_command' | 'messaging_named' | 'connecting_service'
  | 'waiting_for_you' | 'drafting_file' | 'remembering';

export interface LiveState {
  botId: string;
  isRunning: boolean;
  activity: { kind: ActivityKind; detail?: string; since: number } | null;
  awaiting: { reason: string; since: number } | null;
  startedAt: number | null;
}

export interface Routine {
  id: string; botId: string; name: string; prompt: string; schedule: string; timezone: string;
  enabled: boolean; nextRunAt: number | null; lastRunAt: number | null; description: string;
}

/** Which side of the user's life an item belongs to; null = never set. */
export type Area = 'work' | 'personal' | null;

export interface Task { id: string; botId: string; title: string; state: 'working' | 'needs_input' | 'todo' | 'ready' | 'done'; note: string; area: Area; updatedAt: number; summary: string; description: string; dueAt: number | null; source: 'gmail' | 'gdrive' | 'meeting' | null; important: boolean; threadBotId: string | null; createdAt: number; /** True when the task has an email draft waiting to be reviewed or sent (status draft, failed or unknown). Set by the task list routes. */ draftReady?: boolean }

export interface Memory { id: string; botId: string; text: string; createdAt: number; source?: 'chat' | 'learned' | 'meeting' }

export interface Skill { id: string; botId: string; name: string; description: string; body: string; createdAt: number; updatedAt: number }

export interface LibraryFile { name: string; size: number; modifiedAt: number; isDir: boolean }

export interface ComputerState {
  status: 'absent' | 'creating' | 'starting' | 'running' | 'suspending' | 'suspended' | 'resuming' | 'error' | 'stopped';
  computerId: string | null;
  error: string | null;
  screens: { botId: string; screenId: string }[];
}

export interface AppGroup { id: string; label: string; slugs: string[] }

export interface Toolkit {
  slug: string; name: string; logo?: string; description?: string; categories: string[];
  managedAuth: boolean; noAuth: boolean; connected: boolean;
  accounts?: AppAccount[];
}

/** One connected account of a toolkit (no credentials). */
export interface AppAccount {
  id: string;                 // Composio connected account id, ca_...
  toolkit: string;            // toolkit slug, lowercase
  alias: string | null;       // label; null = unlabeled
  status: string;             // 'ACTIVE' | 'EXPIRED' | other Composio statuses
  displayName?: string;       // provider identity, e.g. an email
  createdAt?: string;
}

export interface ConversationSummary { generation: number; title: string | null; fallbackTitle: string; lastActivityAt: number; messageCount: number; current: boolean }

/** Server-sent events on GET /api/events */
export type ServerEvent =
  | { type: 'hello'; serverTime: number }
  | { type: 'rows'; botId: string; generation: number; rows: Row[] }
  | { type: 'cleared'; botId: string; generation: number }
  | { type: 'switched'; botId: string; generation: number }
  | { type: 'live'; state: LiveState }
  | { type: 'roster' }
  | { type: 'bot'; bot: Bot }
  | { type: 'computer'; state: ComputerState }
  | { type: 'routines'; botId: string }
  | { type: 'tasks'; botId: string }
  | { type: 'memories'; botId: string }
  | { type: 'connections' }
  | { type: 'meetings' }
  | { type: 'inbox' }
  | { type: 'objectives' }
  | { type: 'channels' }
  | { type: 'ping' };

export type InboxKind = 'decision' | 'finding' | 'problem' | 'commitment' | 'opportunity' | 'followup';
export type InboxPriority = 'urgent' | 'normal' | 'low';
export type InboxStatus = 'open' | 'done' | 'dismissed' | 'snoozed';
export interface InboxItem { id: string; botId: string | null; kind: InboxKind; priority: InboxPriority; title: string; body: string; recommendation: string; source: string; dedupeKey: string; dueAt: number | null; status: InboxStatus; snoozedUntil: number | null; area: Area; createdAt: number; updatedAt: number }
export interface InboxSettings { workStart: string; workEnd: string; timezone: string }
export type ObjectiveStatus = 'active' | 'waiting' | 'blocked' | 'verifying' | 'paused' | 'done' | 'canceled';
export interface ObjectiveStep { text: string; done: boolean }
export interface Objective { id: string; botId: string; title: string; detail: string; status: ObjectiveStatus; steps: ObjectiveStep[]; blocker: string; evidence: string; dependsOn: string[]; cadenceMin: number | null; nextCheckAt: number | null; createdAt: number; updatedAt: number }
export interface ScannerSettings { enabled: boolean; intervalMin: number }
export interface AutonomyActivity { id: number; botId: string; botName: string; origin: 'routine' | 'self'; tool: string; decision: 'allow' | 'ask' | 'block'; at: number }
export interface PermissionRule { id: string; slug: string; account: string; recipient: string; mode: 'always_allow' | 'needs_approval' | 'blocked'; unattended: boolean; createdAt: number }

export type MeetingStatus = 'queued' | 'transcribing' | 'naming' | 'extracting' | 'saving' | 'publishing' | 'done' | 'failed';

export interface MeetingSegment { stream: 'mic' | 'remote'; speaker: string; start: number; end: number; text: string }

export interface MeetingSpeaker { label: string; name: string | null; source: 'voiceprint' | 'llm' | 'user' | null; seconds: number }

export type MeetingResponse = 'accepted' | 'declined' | 'tentative' | 'needsAction';

export interface MeetingAttendee { name: string | null; email: string; self: boolean; response?: MeetingResponse | null; organizer?: boolean }

export interface MeetingActionItem { owner: string; task: string; due: string | null; mine: boolean; evidence: string }

export interface MeetingMention { name: string; url: string | null; said: string; query: string }

export interface MeetingNotes { title: string; headline?: string; summary: string; decisions: string[]; facts: string[]; actionItems: MeetingActionItem[]; mentions?: MeetingMention[] }

export interface MeetingSummary { id: string; title: string; app: string; trigger: 'auto' | 'manual'; startedAt: number; endedAt: number; status: MeetingStatus; error: string | null; docUrl: string | null; todoCount: number; waiting: string | null }

export interface MeetingDetail extends MeetingSummary { attendees: MeetingAttendee[]; speakers: MeetingSpeaker[]; segments: MeetingSegment[]; notes: MeetingNotes | null }

export type FileStatus = 'processing' | 'ready' | 'partial' | 'unreadable';
export interface Attachment { id: string; name: string; mime: string; size: number; status: FileStatus; summary: string }
export interface FilePart { ord: number; label: string; kind: 'page' | 'sheet' | 'text' | 'image'; text: string; status: 'ok' | 'unclear' | 'skipped'; note: string }
export interface FileInfo extends Attachment { kind: 'upload' | 'result'; botId: string | null; taskId: string | null; createdAt: number; parts: Omit<FilePart, 'text'>[] }
export interface DocSource { fileId: string; label: string }
export interface DocComment { id: string; documentId: string; version: number; quote: string; body: string; status: 'open' | 'sent'; createdAt: number }
export interface CollectionItem { type: 'document' | 'file'; id: string; title: string; updatedAt: number; taskId: string | null; status: string }
export interface HeldTurn { id: string; botId: string; botName: string; kind: 'message' | 'routine' | 'approved_action' | 'bot' | 'system' | 'interrupted'; summary: string; heldAt: number }
export interface ExpiredApproval { id: string; botId: string; botName: string; title: string; createdAt: number }
export interface MissedRun { id: string; kind: 'routine' | 'briefing' | 'checkin'; refId: string; name: string; firstAt: number; lastAt: number; count: number; status: 'pending' | 'ran' | 'skipped'; reason: 'offline' | 'paused' }
export interface ResumePreview { held: HeldTurn[]; expired: ExpiredApproval[]; missed: MissedRun[] }
export type CatchUpMode = 'skip' | 'once' | 'ask';
export interface TaskStep { id: string; title: string; status: 'todo' | 'doing' | 'done' | 'blocked' | 'recheck'; blockedOn: string | null; resumesWhen: string | null; checkedAt: number | null }
export interface TaskConstraint { id: string; text: string; createdAt: number; replacedAt: number | null }
export interface TimelineEntry { at: number; kind: 'request' | 'plan' | 'delegated' | 'decision' | 'file' | 'draft' | 'outcome' | 'constraint'; title: string; detail: string; ref: { botId?: string; seq?: number; fileId?: string; documentId?: string; draftId?: string } }
export interface DayPlanItem { id: string; kind: 'appointment' | 'promise' | 'deadline' | 'task' | 'focus'; title: string; startAt: number | null; endAt: number | null; effortMin: number | null; bucket: 'today' | 'focus' | 'later' | 'delegate' | 'move'; ref: string; reason: string; status: 'open' | 'done' }
export interface DayPlan { date: string; rev: number; updatedAt: number; items: DayPlanItem[] }
export interface SearchTarget { botId?: string; generation?: number; seq?: number; taskId?: string; meetingId?: string; documentId?: string; fileId?: string; part?: number; section?: string }
export interface SearchHit { kind: 'message' | 'task' | 'meeting' | 'draft' | 'document' | 'file' | 'setting'; title: string; snippet: string; at: number | null; channelId: string | null; target: SearchTarget }
