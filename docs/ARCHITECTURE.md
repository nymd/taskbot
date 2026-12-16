# Architecture

grokbot-clone is a web app (`web/`) plus a Node server (`server/`) that runs every Bot's agent loop. The model is Grok 4.7 through the xAI Responses API. Each user's Bots act on one Orgo cloud computer and use apps connected through Composio.

## Components

| Piece | Where | What it does |
|---|---|---|
| API + realtime | `server/src/routes*.ts`, `lib/hub.ts` | JSON over HTTP, plus one Server-Sent Events stream per user (`GET /api/events`) carrying row updates, live state, roster changes and computer state |
| Agent loop | `server/src/agent/loop.ts` | Per-Bot serial queue. Each turn builds the system prompt and history, streams `grok-4.7` with function tools plus server-side `web_search`/`x_search`, runs tool calls, and repeats until the model answers |
| Tools | `server/src/agent/tools.ts` | Computer use (`computer_*`, `open_browser`, `shell`, `save_file`), memory (`remember`/`recall`, `search_history`/`read_history`), routines (cron and app events), tasks, `send_to_bot`, subagents, group chats, `ask_user`, `request_app_connection`, `stay_silent`, plus Composio's meta tools for 1,000+ apps |
| Memory | `server/src/agent/memory.ts`, `agent/prompt.ts`, `agent/history-archive.ts`, `agent/history-search.ts` | Compacts long histories with xAI `POST /v1/responses/compact` (falls back to a summary). Consolidates durable facts after a chat goes idle. Keeps a bounded memory section in the prompt. Compacted history is archived (text only) and searchable with `search_history` / `read_history`, so compaction no longer loses detail |
| Computers | `server/src/computer.ts`, `orgo.ts`, `idle.ts` | One Orgo Linux VM per user, with one Orgo *screen* (a separate X display with its own desktop) per Bot, up to 4, leased least-recently-used among idle Bots. Auto-suspends after 20 idle minutes and wakes on the next computer action |
| Viewer | `server/src/vnc.ts` | WebSocket relay between the browser (noVNC) and Orgo's websockify. The server completes VNC auth upstream, so the VM password, which is root-equivalent, never reaches the browser. It then offers the browser an unauthenticated RFB session. In *watch* mode, keyboard, pointer and clipboard messages are dropped on the server |
| Apps | `server/src/composio.ts`, `triggers.ts` | Catalog (`/api/v3.1/toolkits`), per-user sessions, connect links, tool execution, and triggers (realtime subscription) for event routines. Sign-in uses a Composio-managed Gmail connection and reads the profile email |
| Scheduling | `server/src/routines.ts`, `proactive.ts` | Cron routines (croner), event routines, and proactive check-ins for the primary Bot |
| Voice | `server/src/voice.ts`, `web/src/voice/*` | Mints short-lived xAI realtime client secrets. The browser connects to `wss://api.x.ai/v1/realtime` directly. A small voice agent relays real work to the Bot's text loop (`send_task`) and speaks the result. Also proxies TTS (preview) and STT (dictation) |
| UI | `web/src` | React + zustand. Sidebar, chat, details panel (activity, tasks, library), modals, settings, viewer, voice call bar |

## Transcript model

A conversation is an append-mostly list of **rows**: `seq` (position), `updatedSeq` (a per-Bot revision counter), `kind` and a JSON `body`.

- **Streaming:** a streaming reply is the same row rewritten with a higher `updatedSeq`, so clients just upsert by `seq`.
- **Resetting:** a per-Bot `generation` counter resets the conversation ("new conversation").
- **Model history:** the Responses API input items live separately in `llm_items` (`store:false`), and encrypted reasoning is passed back unchanged.
  - Only the last 3 screenshots stay inline.
  - Orphaned tool calls from an interrupted turn are repaired before the next call.

Row kinds:
- `message`: user or assistant, optionally *from* another Bot or a voice call
- `tool-call`: shown in the UI only as an activity line and a collapsible step list
- `card`: approval, question, connect, draft
- `event`: routine created or run, voice call, group changes
- `notice`

## Approvals

The loop checks policy before executing each tool call:
- A Bot's own computer and shell run freely.
- Composio tools whose slug reads as read-only (`*_GET`, `*_LIST`, `*_SEARCH`, …) run automatically.
- Anything else posts an **approval card** and pauses the turn, saving the pending calls in `pending_turns`. The turn resumes when the user answers.
  - **Allow** runs the call once.
  - **Always allow** stores a per-tool policy.
  - **Don't allow** sends the model a refusal telling it not to retry.
- A new user message closes any pending approval as expired.

## Self-initiated work

Every turn carries an **origin** (`server/src/agent/origin.ts`): `user`, `routine` or `self`. The loop (`server/src/agent/loop.ts`) resolves it once per turn from the trigger (`user`, `routine`, or the origin carried by a `system`/`bot` trigger) and keeps it for the whole turn, stamping `turn_origin` on the bot. History is prepared per origin: a self turn sees its own history unsanitisated, while a non-self turn sees what self-initiated work read replaced with short placeholders. Self-origin `system` triggers that are not continuations are droppable when nothing else is pending.

What a self turn may run without asking is the `selfDecision` gate (`server/src/agent/tools.ts`):
- **Allow:** read, research and drafting built-ins — memory/history/meeting search and reads, web search and page reads, `list_routines`, `list_subagents`, `list_event_triggers`, `stay_silent`, task create/update, `send_to_bot`, `ask_user`, `file_finding` and the objective tools.
- **Block:** subagent control (`spawn_subagent`, `message_subagent`, `stop_subagent`) and any slug the user blocked.
- **Ask:** everything else. A Composio call runs unasked only when every inner slug is strictly read-only (`strictReadOnly`), so an item with a write token in it always asks. On a hidden bot an ask becomes a block. `always_allow` policies never lift an ask on a self turn.

- **Pause switch** (`server/src/routes-autonomy.ts`): `/api/autonomy` reports and sets a per-user pause. Pausing interrupts the running self-origin turns; queued self work is skipped. Each decision for non-user origins is recorded in `autonomy_activity`, pruned after 30 days, and served as an activity feed.
- **Needs you inbox and web push** (`server/src/inbox.ts`, `push.ts`): bots file findings and problems into a per-user inbox with dedupe, priority ordering, snooze and per-source dismissal. An urgent item is pushed now inside the user's working hours, otherwise a minute tick delivers it once the window opens. Push is payload-less (VAPID-signed POST, no RFC 8291 encryption): the browser is told only that something landed and fetches the inbox itself.
- **Objectives** (`server/src/objectives.ts`): multi-day goals owned by a bot, with steps, blockers and dependencies. Due objectives enqueue self turns to make progress (capped at 24 wakes per user per 24 h, 20 active objectives per user); completion is verified in a separate turn before it counts.
- **Proactive scanner** (`server/src/scanner.ts`): off by default. When enabled it runs every 30 minutes (configurable, 15–1440) and, if the user has not written in 20 minutes and has active app accounts, enqueues a self scan of the primary Bot.
- **Standing permission rules** (`server/src/permissions.ts`): rules the user sets through `/api/permissions`, scoped by tool, account and recipient, with modes `always_allow`, `needs_approval` and `blocked`, evaluated before the per-tool policy. A hard block or blocked rule can never be lifted.
- **Action ledger and restart recovery** (`server/src/reliability.ts`): every approved external action is ledgered by `bot_id` + `call_id`, so a crash never repeats one. On startup, `pending_turns` whose approval is gone are closed without executing anything (the ledger says what ran), running tool-call rows become `error` with an "Interrupted by a restart" note or an outcome-unknown message, and bots whose turn was not user-origin file an inbox item. A bot running over 30 minutes files a stall item that closes when it finishes.

## Shared memory, commitments and briefings

- **Shared memory** (`server/src/shared-memory.ts`): facts about the user's world (people, orgs, projects, preferences, facts), shared by every Bot. Each entry is `active`, `proposed` or `outdated`; activating an entry that has a `replaces_id` marks the memory it replaces as outdated. Active entries are injected into every Bot's prompt and voice prompt (capped at 4000 characters / 12 entries). Entries untouched for 180 days are flagged stale. The user reviews proposals under Memory (the **Memory** view in the sidebar) and keeps or discards them.
- **Commitments** (`server/src/commitments.ts`): things the user owes someone (`by_user`) or is owed (`to_user`), with counterparty, summary, optional due date, and status `proposed`, `open`, `done` or `dropped`. A minute tick files one Needs you item per open commitment that fell due and was never notified. Updating or deleting a commitment also resolves its pending inbox items.
- **Proposal-only tools** (`server/src/agent/tools-p1.ts`): `remember_shared`, `recall_shared`, `track_commitment` and `list_commitments`. The models can only *propose* shared memories and commitments (capped at 100 proposals each); only the user activates them. `recall_shared` sees kept memories only, never proposals.
- **Briefings** (`server/src/briefings.ts`): per-user, opt-in morning, evening and weekly briefings plus **Meeting prep** and **Watch for calendar conflicts** settings, in the user's timezone. A minute tick checks a 2-hour due window; when one is due and the user has not written in 20 minutes, it claims a daily slot and enqueues a read-only self turn on the primary Bot. The wake text forbids writes, approvals and messaging; the turn files one `file_finding` (deduped per day) and calls `stay_silent`.
- **Slot claims** (`server/src/p1-slots.ts`): `claimSlot`/`releaseSlot`/`claimsSince` give each user unique, insert-or-ignored slot keys (e.g. `wake:briefing:morning:<date>`, `followup:<meetingId>`), so a wake fires at most once and per-kind/per-day caps can be counted.
- **Meeting follow-up** (`server/src/meetings/pipeline.ts`): opt-in (**Follow up after recorded meetings**). After a recorded meeting finishes, a read-only self turn re-reads the meeting, extracts commitments and follow-up drafts, and files them as one `followup` finding — capped at 6 follow-ups per user per 24 h.
- **Scanner instructions** (`server/src/scanner.ts`): the proactive scan also looks for commitments the user made or is owed, deadlines in the next 7 days, messages waiting on the user, and things the user said they would do, drafting replies in the finding's recommendation without sending anything.

## Documents, delegated work and the background cap

- **Documents** (`server/src/deliverables.ts`, `agent/tools-deliverables.ts`): versioned documents the user keeps and reviews — reports, notes, plans, data files, code. Each version is 1..200-character title and at most 40,000 characters of text, filed under origin `user`, `routine` or `self`; the newest 50 versions are kept per document (the newest accepted one survives pruning), up to 200 documents per user. A version a `user` turn writes is `accepted`; a routine or self turn's is a `proposed` version. A self turn reads proposals and drafts; user and routine turns see only accepted versions, so a proposal the user has not reviewed reads as "waiting for the user to review it". Reads come paged (12,000 characters), and `save_deliverable` on an existing document must carry the `base_version` it last read — a stale base is refused, not overwritten. The user reviews versions under **Documents** in the sidebar.
- **Login handoff** (`server/src/login-waits.ts`, `agent/tools-login.ts`): `request_login` posts a login card (site, reason, Done and Cancel buttons) and ends the turn. While a login wait is open, every gated tool — computer actions, `open_browser`, `shell`, `save_file`, `request_captcha_help`, `delegate_coding_task`, web search and page reads — is refused with "Not run: the user is signing in on the computer" and never executes. A gated call already running when the user starts signing in has its output withheld and reports that it may have taken effect. Done and Cancel (`POST /api/login-waits/:id/done|cancel`) close the wait, update the card, and enqueue a continuation trigger for the bot. Waits expire after 30 minutes and are cancelled on bot delete.
- **Approving from Needs you** (`GET /api/approvals/:id` in `server/src/routes.ts`): every approval — regardless of origin (`user`, `routine`, `self`) — files a Needs you inbox item so the user can answer it from a phone without opening chat. The GET endpoint returns the full approval detail (recomputed from stored args with all control and private-use characters escaped, up to 20,000 characters); an approval larger than that is denied with "too large to approve" only for a self request or a `delegate_coding_task` call; a large approval from a chat turn or a routine still files its inbox item, which says the request is too large to show there and must be answered in the chat (Needs you offers no Allow for it). Allow is shown only next to the complete arguments so the user never approves a truncated or reformatted view.
- **Delegated coding work** (`server/src/delegations.ts`, `agent/tools-delegations.ts`): `delegate_coding_task` hands a brief to Claude Code or Codex running on the user's own computer. The call always waits for the user's approval (never a standing allow), then starts a detached script under `/root/grokbot/delegations/<id>` on the user's machine via Orgo bash. A minute tick polls each running row for the script's exit file and the output tail, marks it `review` or `failed`, kills runs over 2 hours (failed after 24 even when the poll call fails), and files a Needs you item per finished run for the user to accept or reject. The CLI must be installed and signed in on that computer. At most 3 runs per user run at once.
- **Background-turn cap** (`server/src/self-budget.ts`): every self-origin turn — a self wake, a self bot message — is admitted against the user's daily cap (default 100, 0..10000, `Background turns per day` under Objectives → Autonomy) in a rolling 24-hour window; at the cap, the turn is skipped, and a queued self bot message still spends a slot when it is later dropped. Turns the user triggers themselves (their own buttons, their own messages) are not counted, and routine turns are not counted either. Log rows older than 48 hours are pruned.

## Bots working together

- **`send_to_bot`:** delivers a message to another Bot's queue. The reply comes back the same way.
- **Subagents:** hidden child Bots with their own context and screen. They report back with `send_to_bot` and are removed with `stop_subagent`.
- **Group chats:** a Bot row with `kind='room'` and a member list. A user message goes to the @mentioned members, or to all members (up to 3). Each member answers in the group with `post_to_group`.

## Data

SQLite (`data/grokbot.db`, WAL) holds:
- users and sessions
- Bots, rows, model history
- approvals, policies
- routines, tasks, memories, skills
- history archive (compacted history, full-text indexed)
- computers and screen leases
- Composio session ids, compactions, check-in settings
- inbox items and settings, objectives, permission rules, push subscriptions and keys
- autonomy settings and activity, scanner settings, action ledger, reliability incidents
- shared memories, commitments, briefing settings, slot claims
- deliverables and their versions, delegations, login waits, background-turn budget settings and turn log

Secrets live only in `.env` on the server.

## External services

| Service | Used for | Notes |
|---|---|---|
| xAI | `grok-4.7` (Responses API), realtime voice, TTS, STT | `prompt_cache_key` per Bot and generation, `safety_identifier` from a hashed user id |
| Orgo | VMs, screens, actions (screenshot, click, type, key, scroll, drag, bash), VNC, files | Rate limit is about 600 control calls/min per computer. An in-VM executor is a possible next step |
| Composio | Sign-in, connectors, marketplace, triggers | Uses Composio-managed OAuth apps by default. Register your own OAuth clients for production branding |
