# Meeting notes

Taskbot can take notes of your calls. It listens to two streams at the same time — your microphone, and the audio coming through your headphones — and after the call it transcribes both, names the speakers, writes notes into a Google Doc, and adds your to-dos to your tasks. Nothing joins the meeting: taskbot only listens to the audio on your own machine, so the other participants see no bot and get no notification.

## Privacy

- The audio stays on this box. It is transcribed locally, and recordings are deleted once transcribed. A meeting that failed keeps its audio for up to 7 days so it can be retried.
- The transcript and the notes stay in taskbot's local database; the notes are also published to a Google Doc in Drive.
- taskbot does not announce that it is listening. Tell your participants you take notes — in some places (and under some rules) everyone on the call has to consent to being recorded.

## Setup

### 1. Environment

Add these to taskbot's `.env`:

| Variable | Purpose |
| --- | --- |
| `MEETINGS_TOKEN` | Token the recorder uses to talk to taskbot |
| `MEETINGS_USER_EMAIL` | The email of the taskbot user that owns the recorded meetings (the account you sign in to taskbot with) |
| `MEETINGS_NOTES_ACCOUNT` | Google account whose Drive holds the notes (connect it in Apps with the same label) |
| `MEETINGS_NOTES_FOLDER` | Drive folder the notes go into (default `Meeting notes`) |
| `MEETINGS_VOICE_MATCH` | Voice-match confidence threshold (default `0.6`) |
| `MEETINGS_LINK_LOOKUP` | Search the web for a tool's official link (default on; `0` turns it off) |
| `HF_TOKEN` | Hugging Face token for the speaker-separation model |
| `TRANSCRIBER_URL` | Where the server talks to the transcriber (default `http://127.0.0.1:8772`) |
| `TRANSCRIBE_DEVICE` | `auto` (default: the GPU with the most free memory when it has enough, else CPU), `cpu`, or `cuda:N` |
| `TRANSCRIBE_MIN_FREE_MB` | Free GPU memory needed for `auto` to use a GPU (default `7000`) |
| `TRANSCRIBE_MODEL` | Whisper model the transcriber uses (default `large-v3-turbo`) |
| `TRANSCRIBE_CPU_THREADS` | CPU threads for transcription when running on CPU (default `16`) |
| `TRANSCRIBE_LANGUAGE` | Spoken language for transcription (default `en`; empty = detect per recording, which can pick the wrong language when a call starts with silence) |
| `MODEL_LEASE_URL` | Base URL of the host switcher's lease API; off unless URL, token AND profile are set (see **Model lease**) |
| `MODEL_LEASE_TOKEN` | Bearer token the lease API expects (a long random string) |
| `MODEL_LEASE_PROFILE` | The switcher profile that serves `LLM_MODEL` |
| `MODEL_LEASE_HOLDER` | Name this taskbot instance holds the lease under (default `taskbot`) |

The recordings live in `data/meetings` in the repo. The `TRANSCRIBE_*` and `HF_TOKEN` values are read by the transcriber container from the same `.env`, passed through docker compose.

The speaker-separation models on Hugging Face are gated: `pyannote/speaker-diarization-3.1` and `pyannote/segmentation-3.0`. Open each page with your `HF_TOKEN` account, accept its terms, and make sure the token is allowed to download it.

### 2. Transcriber

Create the data dirs as your user first, so the container (uid 1000) can write them:

```bash
mkdir -p data/meetings data/transcriber-cache
```

Then start it:

```bash
docker compose up -d --build transcriber
```

The transcriber listens on `127.0.0.1:8772`. Roughly real time or slower on CPU; check the transcriber log for the measured time. Each job runs in its own process pinned to the GPU it picked, so a transcription never lands on the GPU another model is already using.

### 3. Google Docs and Drive

In taskbot's **Apps**, connect **Google Docs** and **Google Drive** with the label set in `MEETINGS_NOTES_ACCOUNT`. When that is empty, the notes go to the account whose calendar had the meeting, so Docs and Drive need that same label.

### 4. Recorder daemon

```bash
cp meetrec/meetrec.service ~/.config/systemd/user/
cp meetrec/meetrec.env.example ~/.config/meetrec.env
chmod 0600 ~/.config/meetrec.env
systemctl --user enable --now meetrec
```

Fill in `~/.config/meetrec.env` (copy of `meetrec/meetrec.env.example`) with the same values as your `.env`.

### 5. Start and stop by hand

```bash
PYTHONPATH=/home/alex/repos/taskbot/meetrec python3 -m meetrec start
PYTHONPATH=/home/alex/repos/taskbot/meetrec python3 -m meetrec status
PYTHONPATH=/home/alex/repos/taskbot/meetrec python3 -m meetrec stop
PYTHONPATH=/home/alex/repos/taskbot/meetrec python3 -m meetrec discard
```

With the daemon running, a meeting also starts by itself when a supported call app opens the microphone. A meeting ends 30 seconds after the call app releases the microphone. Recordings stop after 4 hours; a call still running then continues in a new recording only when the call app is detected, a manual recording just stops at 4 hours.

## Model lease

`LLM_MODEL` usually sits on a model server that coding agents share. When `MODEL_LEASE_URL`, `MODEL_LEASE_TOKEN` and `MODEL_LEASE_PROFILE` are all set (and `LLM_BASE_URL` is not an xAI endpoint), the meeting pipeline asks the host service for the model — a lease — before it names speakers or writes notes, and waits for it instead of failing the call: the meeting keeps the step it was on, shows **Waiting for model** with the reason the switcher gave (how much longer the model server has to be quiet, or what is using it), and runs on by itself once the model is served. A **Retry**, or a new upload, gives a waiting meeting another try straight away. Without those three variables nothing is asked and the model is called directly, as before.

- The switcher decides when the model moves. It only switches once the model server has been idle for its idle window (10 minutes), which is why a wait can be long; the rules and the API are described in the **Model lease** section of the llm repo README.
- taskbot keeps the lease with a heartbeat and lets go as soon as no meeting still needs the model: when no meeting is left queued, transcribing, naming or extracting, the lease is released and the model goes back to the other agents.
- A taskbot that dies while holding the lease stops heart-beating, and the switcher restores the previous model once the lease times out; the unfinished meetings are picked up again when the server starts.
- A meeting that already failed with a missing-model error is put back on the step that failed by itself, up to 3 times, so a model that comes back later finishes old calls without a hand-made **Retry**. A failure to switch the model at all is reported as `model switch failed: ...` and is not retried on its own.

## Where the notes land

Each Doc goes to `<MEETINGS_NOTES_FOLDER> / <calendar event title or Unscheduled> / <date> – <short title>`, so every call of one recurring series shares a Drive folder. The folder name is the title of the calendar event the call matched; a call that matched no event goes to `Unscheduled`. The Doc is named for the day of the call in your desktop time zone and a short headline for what the call covered, e.g. `Meeting notes / Weekly sync / 2026-03-05 – Roadmap planning`.

The attendee list comes from the calendar invite and shows each person's yes/no/maybe answer for that day (accepted, declined, tentative, or no answer yet).

The notes also have a **Tools and sites mentioned** section: the software, products and websites named in the call. A link is used when the address was spoken in the call; otherwise taskbot searches the web (SearXNG, when `SEARXNG_URL` is set) with the tool name the model wrote — a short search query — which SearXNG forwards to public search engines, and keeps a link only when the site's own domain name matches the tool's name, so a name with no matching site is listed without a link. Set `MEETINGS_LINK_LOOKUP=0` to turn the lookup off.

When the Doc cannot be moved into its folder, the meeting shows as failed with that error and a **Retry**; Retry moves the Doc that was already created instead of making a second one.

## How detection works

The recorder watches PipeWire. `MEETREC_APPS` lists the app names that count as a call (default: `zoom`, `chrome`, `chromium`, `firefox`, `brave`); a meeting starts when one of those apps opens a microphone (any input device, not only the default). The recorder records the microphone that app uses and the output device it plays to, falling back to the defaults.

Its limits:

- While you are muted, what you say still counts as yours.
- Other sounds that reach your headphones (a second call, the room) get recorded too.
- Switching audio devices mid-call is not followed.

## In the web app

**Meetings** sits next to **Tasks** in the sidebar. Each row shows the title, when it happened, the app, its status, the to-dos it produced, and a link to the Doc. The detail pane lists the speakers — rename one there to teach taskbot that voice for future meetings, and about a minute later taskbot also rewrites that meeting's Doc with the new name in the transcript and wherever the notes said `Speaker N` (any hand edits you made in the Doc are replaced when it does, and the Doc keeps its title and folder) — the notes (summary, decisions, action items, facts), and the full transcript. A failed meeting shows its error and a **Retry**; **Delete** removes the meeting but leaves the Doc in Drive.

## Asking about your meetings

Every finished call is indexed for search: each speaker's lines in the transcript and every item in the notes. Ask your Bots about a call in chat — who said what, what was agreed, which to-dos came out of it, which tools were mentioned — and they use `search_meetings` (words, a speaker, or a date range) followed by `read_meeting` to read around the best hit, quoting the meeting title and date back to you.

Each line is stored with the speaker's label and shown with the speaker's current name, so renaming a speaker in the web app makes their lines and notes findable under the new name right away. Deleting a meeting drops it from the index; calls recorded before the index existed are indexed when the server starts.
