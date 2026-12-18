<p align="center">
  <img src="assets/readme-banner.svg" alt="Taskbot — Your team. Their own computers." width="100%">
</p>

<p align="center">
  A self-hosted assistant that works on your tasks, with computer use, connected apps, memory, and voice.<br>
  Built with Orgo and Composio.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#what-you-can-do">Features</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="#development">Development</a> ·
  <a href="https://github.com/nymd/taskbot/issues">Issues</a>
</p>

---

Give a Bot a job, connect the apps it needs, and follow its work in chat or as tasks. Each Bot has a name, its own memory and a desktop you can watch or take over. Bots work together, run recurring jobs, and bring you the things that need a decision.

You run it yourself, with your own model and keys. Conversations, settings, files and agent state stay in a local SQLite database and data directory.

## What you can do

**Hand over work**
- **Chat and tasks.** Start a task and it runs on its own thread, with a plan and drafts to review.
- **A real computer.** Bots browse, run shell commands and use a full Linux desktop, in local Docker containers or Orgo VMs. Watch live or take control.
- **Connected apps.** Gmail, Google Calendar, Drive, Slack, GitHub and more through Composio.
- **Files.** Attach PDFs, Office documents, CSVs, text and images to a message or task. Bots read them page by page and can keep files made on their computer.
- **Teams and channels.** Bots delegate to each other and join group chats. Channels keep a topic's chats, documents, commitments and memories apart.

**Review what comes back**
- **Needs you.** One inbox for approvals, questions, findings and problems.
- **Documents.** Every version of what a Bot writes: edit, compare, restore, and accept or delete proposals.
- **Email is drafted, never sent.** A Bot writes the draft; you press Send.

**Keep things moving**
- **Routines** on a schedule or on app events, with missed runs recorded after downtime.
- **Objectives and commitments:** multi-day goals, and who owes what to whom.
- **Daily plan and briefings:** today's appointments and work, morning and end-of-day summaries, meeting prep.
- **Proactive scan** (off by default) that turns requests in your mail and Drive comments into tasks.
- **Meeting notes** from your own calls, with speakers named and to-dos added. Nothing joins the meeting. See [Meeting notes](docs/MEETINGS.md).
- **Voice** calls and dictation (needs an xAI key).

## You stay in control

- **Approvals.** Writes through connected apps pause for you, with the full arguments shown. "Always allow" names the one tool and account it covers.
- **Drafts only.** Sending mail through connected apps is blocked at the tool gate, whatever a permission rule says. `ALLOW_EMAIL_SEND=1` turns this off. The browser, shell and coding agents are covered by instruction only: a Bot could still click Send in its browser.
- **Its own initiative is limited.** On turns you did not start, a Bot may read, research and draft; anything else asks first. Background turns have a daily cap, and **Pause proactive work** stops check-ins, scans and objective work.
- **Sign-ins are yours.** While you sign in on a Bot's computer, its computer and browser tools are off.
- **Delegated coding.** Handing work to Claude Code or Codex on the Bot's computer always asks first.

## iPhone app

A native SwiftUI app (iOS 18 or newer) lives in [`ios/`](ios/): Needs you, chats, tasks, attachments, documents, meetings, automation and settings, plus home-screen widgets and Siri shortcuts.

1. Put the server behind HTTPS and set `TASKBOT_DEVICE_URL` to that address.
2. Set `ALLOWED_EMAILS` and `DEV_LOGIN=0`.
3. Open `ios/Taskbot.xcodeproj` in Xcode, choose your signing team, and run it on your phone.
4. In the web app, open **Settings → iPhone**, choose **Connect iPhone** and scan the code.

Push notifications need a paid Apple Developer account: set `APNS_KEY_PATH`, `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_TOPIC`. Push stays off until all four are set. Web push works without it: open **Needs you** and turn on **Notify me on this device** (HTTPS or localhost; on iPhone, add the site to the Home Screen first).

## Quick start

You need **Node.js 22.22 or newer**, Docker for local desktops, and `poppler-utils` if Bots should read PDFs.

```bash
git clone https://github.com/nymd/taskbot.git
cd taskbot
npm ci
cp .env.example .env
npm run desktop:build      # the desktop image Bots work in
```

Set in `.env`:

| Variable | Purpose |
| --- | --- |
| `SESSION_SECRET` | Required. `openssl rand -hex 32` |
| `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` | Any OpenAI-compatible server with the Responses API, local or xAI |
| `COMPOSIO_API_KEY` | Optional: app connections and Google sign-in |
| `ALLOWED_EMAILS` | Who may sign in. Empty allows anyone |
| `ORGO_API_KEY`, `ORGO_WORKSPACE_ID` | Only for Orgo computers |
| `XAI_API_KEY` | Only for xAI models or voice |

[`.env.example`](.env.example) lists the rest. Then run the API and the web app:

```bash
npm run dev -w server
npm run dev -w web         # in a second terminal
```

Open **[localhost:5180](http://localhost:5180)** and sign in with Google, or with the local email form while `DEV_LOGIN=1`. Turn `DEV_LOGIN` off and set `ALLOWED_EMAILS` before anyone else can reach the server.

For a built version: `npm run build && npm start`, served at [localhost:8770](http://localhost:8770). Set `APP_URL` and `SERVER_URL` to the address you use.

## Run with Docker

The root [docker-compose.yml](docker-compose.yml) runs the server (which also serves the built web app), SearXNG and the meeting transcriber.

### One-time setup

Every `docker compose` command needs `DOCKER_GID` and `SEARXNG_SECRET` in `.env` first. The container runs as your host user (`${UID:-1000}:${GID:-1000}`); if your uid or gid isn't 1000, set `UID` and `GID` in `.env` too. If SearXNG was started from the old `local/docker-compose.yml`, stop it with `docker compose -f local/docker-compose.yml down` before switching; with that file gone, use `docker rm -f taskbot-searxng`.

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

The `transcriber` service (meeting notes) asks for an NVIDIA GPU. On a machine without one, start only the other two:

```bash
docker compose up -d --build taskbot searxng
```

### Logs

```bash
docker compose logs -f taskbot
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

Taskbot asks the server for the model's context window: it reads the entry whose `id` is `LLM_MODEL` from `GET <LLM_BASE_URL>/models` (fields `context_length`, `context_window`, `max_model_len` or `meta.n_ctx`) and checks again every 5 minutes. This is not used with xAI. With a known window of C tokens, 4,096 are kept for the answer; of the rest, a main bot compacts its history at 55%, a subagent at 35%, and one step's tool results are cut to 25% in total. For C = 40,960: about 20,000 tokens for a main bot, 13,000 for a subagent, 9,200 for one step's tool results. When the window is unknown and nothing is set, compaction starts at about 75,000 tokens (300,000 characters), sized for xAI.

If the server still rejects a call as too long, the bot shows "Context full: compacting older steps and continuing.", compacts harder and retries, up to twice. Compacted history stays searchable via `search_history`. Local servers that share one KV cache across parallel requests (for example NInfer) share the window between the main bot and its subagents running at the same time.

| Setting | Default | Meaning |
|---|---|---|
| `TASKBOT_COMPACT_TOKENS` (or `TASKBOT_COMPACT_CHARS`) | 55% of the window minus the answer reserve | fixes the main bot's compaction budget and caps the subagents' |
| `TASKBOT_SUBAGENT_COMPACT_TOKENS` | 35% of the window minus the answer reserve | fixes the subagents' compaction budget |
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

The server creates a container on first computer use on the bridge network `taskbot-desktops` (interface `gb-desktops`; containers cannot reach each other), with `/root` on a named volume `<container>-root`. Idle computers pause.

Container secrets are derived from `SESSION_SECRET`. Changing it means removing the old desktop containers (their volumes keep the files):

```bash
docker rm -f $(docker ps -aq --filter label=taskbot.desktop=1)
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

## Development

```bash
npm run typecheck      # server and web
npm run build          # both
npm test               # server tests
npm run test:desktop   # desktop control service tests
```

```text
server/src/   API, agent runtime, tools, integrations
web/src/      web app
ios/          iPhone app, widgets and the TaskbotKit package (swift test)
desktop/      the Bot desktop image
transcriber/  local speech-to-text service
meetrec/      call recorder for meeting notes
docs/         architecture and guides
```

`node tests/e2e.mjs http://localhost:8770` runs an end-to-end pass against a running server with `DEV_LOGIN=1`; it calls real providers and needs Google Chrome.

Bug reports and pull requests are welcome. Run the typecheck, build and tests, and never commit keys, `.env` files, databases or screenshots with personal information.

## Project status

Experimental, under active development, and not security audited. A user's Bots share one computer, including its files and browser sessions, channels too. Approvals for connected apps do not cover everything a Bot can do through its browser or shell.

Some newer features have server support before they have screens: search across everything, task timelines, document comments and export, and a full pause of all work.

See the [architecture guide](docs/ARCHITECTURE.md) and the [Orgo guide](docs/orgo-builder-guide.md).

## License and credits

Project code is available under the [MIT license](LICENSE). Third-party artwork and trademarks retain their owners' rights; see [third-party notices](THIRD_PARTY_NOTICES.md).

Built with [xAI](https://x.ai), [Orgo](https://orgo.ai), and [Composio](https://composio.dev). This is an independent project, unaffiliated with xAI or Cursor/Anysphere.
