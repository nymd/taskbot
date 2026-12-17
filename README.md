<p align="center">
  <img src="assets/readme-banner.svg" alt="Grokbot Clone — Your team. Their own computers." width="100%">
</p>

<p align="center">
  A self-hosted Grok Bot clone with computer use, connected apps, memory, and voice.<br>
  Built with the public Grok API, Orgo, and Composio.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#what-you-can-do">Features</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="#development">Development</a> ·
  <a href="https://github.com/nickvasilescu/grokbot-clone/issues">Issues</a>
</p>

---

Give a Bot a job, connect the apps it needs, and follow its work in chat. Each Bot has a name, a look, its own memory, and a desktop you can watch or take over. Bots can work together, run recurring tasks, and talk with you over voice.

Grokbot Clone recreates the Grok Bot experience with a runtime you can run and modify yourself. You bring your own API keys; conversations, settings, and agent state live in a local SQLite database.

## What you can do

- **Give every Bot a role.** Set its instructions, appearance, thinking effort, skills, and memories. Make one your primary point of contact.
- **Put it to work on a computer.** Bots browse websites, run shell commands, and use a full Linux desktop through Orgo. Watch live, take control, and find saved work in the Library.
- **Connect your apps.** Google sign-in and app connections run through Composio. Read actions run automatically; Composio write actions pause for approval, with an option to remember your choice.
- **Build a team.** Bots delegate work, start subagents, and join group chats with @mentions.
- **Keep work moving.** Schedule routines, react to app events, and let your primary Bot check in proactively.
- **Keep context.** Bots retain durable memories, recall earlier facts, and compact long conversations.
- **Talk it through.** Realtime voice calls hand tasks to the same Bot runtime. Voice selection, speed, previews, and push-to-talk dictation are included.
- **Take meeting notes.** Grokbot listens to your calls, names the speakers, writes the notes to a Google Doc, and adds your to-dos to your tasks — nothing joins the meeting. See [Meeting notes](docs/MEETINGS.md).

Each user's Bots share one Orgo VM, with up to four separate Bot desktops active at once. Idle computers can sleep and wake when needed.

## Needs you

Bots do more than answer. They check in on their own, work toward goals you give them, and file findings for you.

- **Needs you inbox.** Bots file findings and problems here. Items are deduplicated, ordered by priority (urgent first), and can be snoozed or dismissed. Only urgent items send a push notification: immediately during your working hours, otherwise when your working hours next begin. Everything else waits in the inbox without notifying you.
- **Objectives.** Multi-day goals owned by a Bot, with steps, blockers, and dependencies. Bots enqueue self turns to make progress (capped at 24 wakes per user per 24 h, 20 active objectives per user), and completion is verified in a separate turn before it counts.
- **Proactive scan.** Off by default. Turn on **Scan on a schedule** under **Objectives** and Grokbot looks across connected apps and files every 30 minutes (configurable, 15–1440) — but only when you have not written in 20 minutes and have active app accounts. It also reads the last 7 days of every connected Gmail account and the comments on recently modified Google Drive files, and files a to-do task for each message or comment that asks something of you — read-only, each keyed to its source so it never comes back once you have dealt with it.
- **Pause switch.** **Pause everything grokbot does on its own** (Objectives → Autonomy) stops check-ins, scans, and objective work; your routines keep running. Every self-initiated decision is recorded in a recent-activity feed there.
- **Asks before changing anything.** On its own turns a Bot may read, research, and draft without asking. Everything else — for example a Composio call with any write in it — pauses for your approval first, and subagent control and blocked tools stay out of reach. The one exception is a standing **Always allow** rule you have explicitly marked to also apply when grokbot works on its own.
- **Bots draft email, they never send it.** A send (Gmail, Outlook, Google Super, Mailgun, Sendgrid, Resend) is blocked at the tool gate on every origin — chat, routines and a Bot's own work — no matter what a policy row, an Always allow answer or a permission rule says; the Bot writes a draft and tells you it is ready to review and send. Composio's code-running and raw-API tools (workbench, remote shell, proxy) are off while drafts-only is on: a Bot uses `COMPOSIO_MULTI_EXECUTE_TOOL` with a specific app tool instead. Set `ALLOW_EMAIL_SEND=1` in `.env` to turn the rule off. The browser, the shell and coding agents are covered by instruction only: a Bot can still click Send in its browser, run a shell command or hand a coding agent a task.

### Web push

To get notifications, open **Needs you** and turn on **Notify me on this device**. Push needs HTTPS (or localhost), so host behind a reverse proxy with TLS. `PUSH_SUBJECT` in `.env` is an optional `https:` or `mailto:` contact sent to push services; left empty, `SERVER_URL` is used when it is https. On iPhone, add the site to the Home Screen first (Share → Add to Home Screen) and open it from there — iOS only delivers web push to sites installed this way.

## Memory and briefings

- **Memory view.** Open **Memory** in the sidebar to see what your Bots have learned about you and your team: people, orgs, projects, preferences, and facts. Bots can only propose entries; under **Waiting for you** you keep (**Remember**) or discard each one, and kept memories are shared by every Bot. Entries go stale after 180 days and move to **Check this**.
- **Commitments.** Under **Objectives → Commitments**, track what **You owe** and what is **Owed to you**. Bot proposals appear under **Waiting for you** until you **Track** or **Discard** them, and due commitments show up in your Needs you inbox.
- **Briefings.** Under **Objectives → Briefings**, turn on a **Morning briefing**, **End-of-day summary**, **Weekly review**, **Meeting prep**, and **Watch for calendar conflicts** in your own timezone. **Follow up after recorded meetings** has a Bot read each recording and draft follow-ups for your Needs you inbox. All of these are off until you switch them on, and none of them run while the pause switch is on.

## Documents and delegated work

- **Documents.** Open **Documents** in the sidebar to see the documents your Bots write — reports, notes, plans — with every version under **Version**. A version a Bot writes on its own is marked **Proposed** with a **Waiting for you** badge until you **Accept** it. A bot working on its own can read its own proposed versions; bots answering you or running a routine see only accepted ones.
- **Delegated work.** Your Bots can hand a coding task to Claude Code or Codex running on your own computer (**Objectives → Delegated work**). It always asks for your approval first, then runs detached; when it finishes, a Needs you item asks you to accept or reject the result. The `claude` or `codex` CLI must be installed and signed in on the computer grokbot controls. A shell command that names `claude` or `codex` also asks for your approval first — a check on the command text, not a sandbox.
- **Signing in for your Bot.** When a Bot needs you to sign in on its computer, it sends you a card with the site and a reason, and its turn ends. Until you press **Done** or **Cancel**, none of its computer or browser tools run. A call that was already running when you started signing in has its output withheld and tells the bot to check before repeating anything. Waits expire after 30 minutes.
- **Approve from Needs you.** Approval cards — for work you asked for, for routines, and for a Bot's own work — file a Needs you item so you can review the full arguments and allow or decline them without opening chat. You never approve a truncated view: Allow appears only next to the complete arguments. Self requests and `delegate_coding_task` calls too large to show in full are denied rather than approved blind; a large request from a chat turn or a routine is not denied — Needs you offers no Allow for it and says to answer it in the chat.
- **Background turns per day.** Under **Objectives → Autonomy**, cap how many turns grokbot runs on its own in a rolling 24-hour window (default 100, 0–10000; 0 stops background turns entirely). Turns you trigger yourself are not counted.

## Channels

Channels are topic-focused work streams under one user. Each channel owns a hidden Bot that copies the owner's primary Bot's look, effort and instructions. When you start or reply to a task inside a channel, it runs on a separate hidden thread Bot labeled 'Task', which is restricted: writes, delegations, and browser actions ask on every call, and "Always allow" is a one-off. The task itself always lives on the owner's Bot. A channel's documents, commitments and memories are its own; a channel never shows in the main bot list, team lists, or group chats. All bots share one computer, so files on disk and browser state are NOT separated between channels.

## Tasks and email drafts

When you start a task or reply to one, the work happens on a dedicated task thread. While working on a task, a Bot can propose an email draft with `propose_email_draft`; the draft appears as a card on the task. The Bot never sends email. You review the draft and press **Send** to send it yourself. Set `ALLOW_EMAIL_SEND=1` in `.env` to turn this rule off.

## iPhone pairing and push

Pair an iPhone to receive push notifications:

1. Set `GROKBOT_DEVICE_URL` in `.env` to your server's HTTPS URL.
2. Set `ALLOWED_EMAILS` to restrict sign-in to your email addresses.
3. Configure APNs by setting `APNS_KEY_PATH`, `APNS_KEY_ID`, `APNS_TEAM_ID`, and `APNS_TOPIC`. Push is off until all four are set.
4. Open grokbot on your iPhone and pair the device.

The server must not be exposed beyond localhost with dev login enabled. Keep `HOST=127.0.0.1`, or set `ALLOWED_EMAILS` and turn `DEV_LOGIN` off before hosting the server where others can reach it.

## Quick start

### 1. Get the project

Install **Node.js 22.22 or newer**, then:

```bash
git clone https://github.com/nickvasilescu/grokbot-clone.git
cd grokbot-clone
npm ci
cp .env.example .env
```

### 2. Configure your keys

Fill in these values in `.env`:

| Variable | Purpose | Required |
| --- | --- | --- |
| `COMPOSIO_API_KEY` | For app connections and Google sign-in | Optional |
| `SESSION_SECRET` | Secret used to sign sessions | Always |
| `ALLOWED_EMAILS` | Comma-separated emails allowed to sign in (empty allows anyone); set it and turn `DEV_LOGIN` off before the server is reachable from anything but this machine | Optional |
| `XAI_API_KEY` | xAI text and voice API access | Only when using xAI |
| `ORGO_API_KEY` | Cloud computer access; with no `COMPUTER_PROVIDER` set, `orgo` is used when this is set | Only for Orgo computers |
| `ORGO_WORKSPACE_ID` | Workspace in which to create computers | Only with `COMPUTER_PROVIDER=orgo` |

Generate a session secret with:

```bash
openssl rand -hex 32
```

Paste the result into `SESSION_SECRET`. The example environment file includes the local URLs, computer size, and optional voice settings. The default model is `grok-4.7`; set `LLM_MODEL` to point at another compatible model (a local server accepts any name), and `XAI_MODEL` for voice.

### 3. Start the app

Run the API in one terminal:

```bash
npm run dev -w server
```

Run the frontend in a second terminal:

```bash
npm run dev -w web
```

Open **[localhost:5180](http://localhost:5180)**. The frontend proxies API requests to port `8770`.

Use **Sign in with Google**, or use the local email form with `DEV_LOGIN=1` (enabled in `.env.example`). Your account starts with a primary Bot. Create another Bot, give it a role, and send it a task.

The first computer task creates a local Docker desktop, or an Orgo VM when `COMPUTER_PROVIDER=orgo`. Model calls, app actions, and computers use your provider accounts and may incur charges.

### Run a built version

```bash
npm run build
npm start
```

The API serves the built app at **[localhost:8770](http://localhost:8770)**. The server listens on `HOST` (default `127.0.0.1`), so when hosting it behind a reverse proxy on another host set `HOST=0.0.0.0` (or the interface your proxy connects to). Set both `APP_URL` and `SERVER_URL` to that address, or to your public HTTPS URL when hosting it, so sign-in redirects return to the right place. Disable `DEV_LOGIN` before exposing the server to other users.

## Run with Docker

The root [docker-compose.yml](docker-compose.yml) runs the server (which also serves the built web app) and SearXNG.

### One-time setup

Every `docker compose` command needs `DOCKER_GID` and `SEARXNG_SECRET` in `.env` first. The container runs as your host user (`${UID:-1000}:${GID:-1000}`); if your uid or gid isn't 1000, set `UID` and `GID` in `.env` too. If SearXNG was started from the old `local/docker-compose.yml`, stop it with `docker compose -f local/docker-compose.yml down` before switching; with that file gone, use `docker rm -f grokbot-searxng`.

```bash
mkdir -p data   # must exist and be owned by the UID/GID the container runs as (your user, uid 1000 by default)
```

Set `DOCKER_GID` (`getent group docker | cut -d: -f3`), `SEARXNG_SECRET` (`openssl rand -hex 32`), `APP_URL` and `SERVER_URL` (both `http://localhost:8770` in Docker) in `.env`, then build the desktop image the server uses:

```bash
docker compose --profile build build desktop
```

### Start

```bash
docker compose up -d --build
```

### Logs

```bash
docker compose logs -f grokbot
```

### Stop

```bash
docker compose down
```

### Development

Use `npm run dev` with Vite on 5180. Never run it while the container is up: both listen on port 8770.

### Security note

The Docker socket gives the container root-equivalent control of the host — the same as running the server as a user in the `docker` group. Keep `HOST=127.0.0.1`.

## Run it fully local

Run the whole stack on one machine, without xAI or Orgo.

### Model

Point `LLM_BASE_URL` at any OpenAI-compatible server that supports function calling and the Responses API, for example `http://127.0.0.1:8000/v1`. Set `LLM_MODEL` to a model it serves; a local server accepts any name. The model needs vision for computer use. Set `LLM_TOOL_IMAGES=message` if the server only reads images in user messages; the default `output` sends tool screenshots in the tool result. xAI-only features (built-in web and X search, server-side compaction) are used only when `LLM_BASE_URL` points at `api.x.ai`.

### Context size

Grokbot asks the server for the model's context window: it reads the entry whose `id` is `LLM_MODEL` from `GET <LLM_BASE_URL>/models` (fields `context_length`, `context_window`, `max_model_len` or `meta.n_ctx`) and checks again every 5 minutes. This is not used with xAI. With a known window of C tokens, 4,096 are kept for the answer; of the rest, a main bot compacts its history at 55%, a subagent at 35%, and one step's tool results are cut to 25% in total. For C = 40,960: about 20,000 tokens for a main bot, 13,000 for a subagent, 9,200 for one step's tool results. When the window is unknown and nothing is set, compaction starts at about 75,000 tokens (300,000 characters), sized for xAI.

If the server still rejects a call as too long, the bot shows "Context full: compacting older steps and continuing.", compacts harder and retries, up to twice. Compacted history stays searchable via `search_history`. Local servers that share one KV cache across parallel requests (for example NInfer) share the window between the main bot and its subagents running at the same time.

| Setting | Default | Meaning |
|---|---|---|
| `GROKBOT_COMPACT_TOKENS` (or `GROKBOT_COMPACT_CHARS`) | 55% of the window minus the answer reserve | fixes the main bot's compaction budget and caps the subagents' |
| `GROKBOT_SUBAGENT_COMPACT_TOKENS` | 35% of the window minus the answer reserve | fixes the subagents' compaction budget |
| (none set) | about 75,000 tokens when the window is unknown | sized for xAI |

### Web search

Bots get the `search_web` and `read_webpage` tools from a self-hosted SearXNG. The SearXNG container is part of the root [docker-compose.yml](docker-compose.yml) (started with `docker compose up -d`; see [Run with Docker](#run-with-docker)).

Then set `SEARXNG_URL=http://127.0.0.1:8771`. Leave it empty to disable local search.

With `READER_LLM_BASE_URL` set (a second OpenAI-compatible model, vision-capable for the screenshot fallback), the bot also gets `read_pages`, which reads many pages at once and returns a short answer per page. The `READER_*` settings are listed in `.env.example`. search_web also starts reading its top results on the reader in the background (`READER_PREREAD`), so a following read_pages call on them often returns at once.

### Computers

`COMPUTER_PROVIDER` defaults to `local`, or to `orgo` when it is unset and `ORGO_API_KEY` is set.

Desktops run in Docker, one container per user. Build the image and give the server's user access to `docker`:

```bash
npm run desktop:build
```

The server creates a container on first computer use on the bridge network `grokbot-desktops` (interface `gb-desktops`; containers cannot reach each other), with `/root` on a named volume `<container>-root`. Idle computers pause.

Container secrets are derived from `SESSION_SECRET`. Changing it means removing the old desktop containers (their volumes keep the files):

```bash
docker rm -f $(docker ps -aq --filter label=grokbot.desktop=1)
```

Recommended host firewall rules (needs root; adjust to your firewall tool) drop new connections from the desktops to the host and to private ranges:

```bash
iptables -I INPUT -i gb-desktops -m conntrack --ctstate NEW -j DROP
iptables -I DOCKER-USER -i gb-desktops -d 10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,169.254.0.0/16 -m conntrack --ctstate NEW -j DROP
```

### Apps

Composio is optional. Without `COMPOSIO_API_KEY` apps are off; sign in with the local email form (`DEV_LOGIN=1`). With it, Gmail, Google Calendar, Slack, GitHub, and other apps connect through it.

### Voice

Voice calls use xAI and need `XAI_API_KEY`. Without it the voice endpoints answer 503 and voice is off.

## How it works

| Layer | Implementation |
| --- | --- |
| Web app | React, TypeScript, Vite, and Zustand |
| Server | Node.js, Hono, SQLite, and Server-Sent Events |
| Agent runtime | Grok Responses API with streaming, tools, memory, and approval handling |
| Computers | Local Docker desktops by default, or Orgo VMs with `COMPUTER_PROVIDER=orgo`; noVNC viewer through a server-side relay |
| Connected apps | Composio catalog, sessions, authentication, tools, and triggers |
| Voice | Grok realtime sessions with a relay into the text agent's task loop |

The server owns the agent loop. It builds context, streams a model response, executes tools, pauses for approvals when required, and continues until the task is done. Voice hands work to that same loop.

For the details, read the [architecture guide](docs/ARCHITECTURE.md), [Orgo integration guide](docs/orgo-builder-guide.md), and [Grok and Composio integration guide](docs/xai-and-composio.md).

## Development

```bash
npm run typecheck           # Check the server and frontend
npm run build               # Build both workspaces
npm test                    # Run the server tests
npm run test:desktop        # Run the desktop control service tests
```

The main source directories are:

```text
server/src/     API routes, agent runtime, tools, and integrations
web/src/        Chat, Bot settings, app connections, computer viewer, and voice
web/artwork/    Original design assets used to generate Bot avatars
web/public/     Static UI assets
tests/          Playwright integration and voice scripts
docs/           Architecture and integration guides
```

### Integration tests

With the server running and `DEV_LOGIN=1`:

```bash
node tests/e2e.mjs http://localhost:8770
```

The suite creates a temporary Bot and exercises chat, computer tools, the live viewer, search, app connections, voice sessions, groups, and settings. Set `E2E_EMAIL` to choose the test account. It calls real providers and requires Google Chrome at `/usr/bin/google-chrome`.

The separate `tests/voice-call.mjs` script is a development harness for two-way audio. It currently contains machine-specific paths and needs adapting before use on another system.

### Contributing

Bug reports, improvements, and pull requests are welcome. For a bug, include the steps to reproduce, expected behavior, Node version, and relevant logs with secrets removed. For larger changes, open an [issue](https://github.com/nickvasilescu/grokbot-clone/issues) first to discuss the approach.

Keep changes focused, run the typecheck and build, and describe how you verified the affected flow. Never commit API keys, `.env` files, databases, or screenshots containing personal information.

## Project status

This is an experimental project. The core workflows are implemented, but it has not undergone a security audit. Bots within an account share a VM; Composio write approvals do not cover every possible action a Bot can take through its browser or shell.

Planned work includes a faster executor inside each VM, file-based skills and task recording, a local-computer companion, and meeting support.

Configuration options for idle suspension, memory consolidation, and history compaction are described in the [architecture guide](docs/ARCHITECTURE.md). Start with [`.env.example`](.env.example) for connection settings.

## License and credits

Project code is available under the [MIT license](LICENSE). Third-party artwork and trademarks retain their owners' rights; see [third-party notices](THIRD_PARTY_NOTICES.md).

Inspired by Grok Bot. Built with [Grok](https://x.ai), [Orgo](https://orgo.ai), and [Composio](https://composio.dev). This is an independent project, unaffiliated with xAI or Cursor/Anysphere.
