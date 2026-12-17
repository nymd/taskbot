import { useEffect, useMemo, useRef, useState } from 'react';
import type { MeetingAttendee, MeetingDetail, MeetingNotes, MeetingResponse, MeetingSpeaker, MeetingStatus, MeetingSummary } from '@shared/types';
import { api, ApiError } from '../../lib/api';
import { clock } from '../../lib/time';
import { useConfigUI, useVersion } from '../../configStore';
import { useStore, useFormFactor } from '../../store';
import { Glyph } from '../config/glyphs';
import { shortDate } from '../config/ui';
import '../../styles/meetings.css';

const STATUS_LABEL: Record<MeetingStatus, string> = {
  queued: 'Queued',
  transcribing: 'Transcribing',
  naming: 'Naming speakers',
  extracting: 'Writing notes',
  saving: 'Saving',
  publishing: 'Uploading',
  done: 'Done',
  failed: 'Failed',
};

function durationLabel(ms: number): string {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

function formatTime(start: number): string {
  const total = Math.floor(start);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function speakerName(s: MeetingSpeaker): string {
  return s.name ?? `Speaker ${s.label.replace(/^S/, '')}`;
}

const SOURCE_LABEL: Record<NonNullable<MeetingSpeaker['source']>, string> = {
  voiceprint: 'voice match',
  llm: 'from the conversation',
  user: 'named by you',
};

function useMeetings(): MeetingSummary[] | null {
  const v = useVersion('meetings');
  const [meetings, setMeetings] = useState<MeetingSummary[] | null>(null);
  useEffect(() => {
    let alive = true;
    api.meetings().then((r) => { if (alive) setMeetings(r.meetings); }).catch(() => { if (alive) setMeetings([]); });
    return () => { alive = false; };
  }, [v]);
  return meetings;
}

function useMeeting(id: string | null): { meeting: MeetingDetail | null; error: string | null; notFound: boolean; refetch: () => void } {
  const v = useVersion('meetings');
  const [meeting, setMeetingState] = useState<MeetingDetail | null>(null);
  const meetingRef = useRef<MeetingDetail | null>(null);
  const setMeeting = (m: MeetingDetail | null) => { meetingRef.current = m; setMeetingState(m); };
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setMeeting(null);
    setError(null);
    setNotFound(false);
  }, [id]);
  useEffect(() => {
    if (!id) return;
    let alive = true;
    api.meeting(id)
      .then((r) => { if (alive) setMeeting(r.meeting); })
      .catch((e) => {
        if (!alive) return;
        if (e instanceof ApiError && e.status === 404) setNotFound(true);
        else if (meetingRef.current === null) setError(e instanceof Error ? e.message : String(e));
      });
    return () => { alive = false; };
  }, [id, v, attempt]);
  const refetch = () => setAttempt((a) => a + 1);
  return { meeting, error, notFound, refetch };
}

function MeetingRow({ m, selected, onOpen }: { m: MeetingSummary; selected: boolean; onOpen: () => void }) {
  return (
    <div className={`meeting-row${selected ? ' is-selected' : ''}`}>
      <button type="button" className="meeting-row__open" onClick={onOpen}>
        <span className="meeting-row__text">
          <span className="meeting-row__title">{m.title || 'Untitled meeting'}</span>
          <span className="meeting-row__meta">
            <span>{shortDate(m.startedAt)}</span>
            <span aria-hidden>·</span>
            <span>{clock(m.startedAt)}</span>
            <span aria-hidden>·</span>
            <span>{durationLabel(m.endedAt - m.startedAt)}</span>
            <span aria-hidden>·</span>
            <span>{m.app}</span>
            {m.todoCount > 0 && <><span aria-hidden>·</span><span>{m.todoCount} to-dos</span></>}
          </span>
        </span>
        {m.waiting
          ? <span className="meeting-chip is-waiting" title={m.waiting}>Waiting for model</span>
          : <span className={`meeting-chip is-${m.status}`}>{STATUS_LABEL[m.status]}</span>}
      </button>
      {m.docUrl && (
        <a className="link-btn link-btn--small meeting-row__doc" href={m.docUrl} target="_blank" rel="noreferrer">Open doc</a>
      )}
    </div>
  );
}

function RenameControl({ meeting, speaker }: { meeting: MeetingDetail; speaker: MeetingSpeaker }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const begin = () => { setName(speaker.name ?? ''); setError(null); setEditing(true); };
  const cancel = () => { setEditing(false); setError(null); };
  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) { cancel(); return; }
    setBusy(true);
    try {
      await api.renameSpeaker(meeting.id, speaker.label, trimmed);
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!editing) return <button type="button" className="link-btn link-btn--small" onClick={begin}>Rename</button>;
  return (
    <span className="speaker-rename">
      <input
        className="text-input speaker-rename__input"
        value={name}
        placeholder="Name"
        autoFocus
        onChange={(e) => { setName(e.target.value); setError(null); }}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } else if (e.key === 'Escape') cancel(); }}
      />
      <button type="button" className="cfg-btn cfg-btn--secondary speaker-rename__save" onClick={submit} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
      <button type="button" className="cfg-btn cfg-btn--secondary speaker-rename__save" onClick={cancel} disabled={busy}>Cancel</button>
      {error && <span className="speaker-rename__error">{error}</span>}
    </span>
  );
}

const RESPONSE_LABEL: Record<MeetingResponse, string> = {
  accepted: 'Yes',
  tentative: 'Maybe',
  declined: 'No',
  needsAction: 'No response',
};

const RESPONSE_ORDER: Record<MeetingResponse, number> = {
  accepted: 0,
  tentative: 1,
  needsAction: 2,
  declined: 4,
};

function attendeeOrder(a: MeetingAttendee): number {
  return a.response === undefined ? 3 : RESPONSE_ORDER[a.response ?? 'needsAction'];
}

function Attendees({ attendees }: { attendees: MeetingAttendee[] }) {
  const ordered = attendees.map((a, i) => ({ a, i })).sort((x, y) => attendeeOrder(x.a) - attendeeOrder(y.a) || x.i - y.i);
  return (
    <section className="meeting-section">
      <div className="section-label">Attendees</div>
      <div className="meeting-attendees">
        {ordered.map(({ a }) => (
          <div key={a.email} className="meeting-attendee">
            <span className="meeting-attendee__name">{a.name || a.email}</span>
            {a.name && <span className="meeting-attendee__email">{a.email}</span>}
            {a.organizer && <span className="meeting-attendee__organizer">Organizer</span>}
            {a.response !== undefined && (
              <span className={`meeting-chip meeting-attendee__chip is-${a.response ?? 'none'}`}>{RESPONSE_LABEL[a.response ?? 'needsAction']}</span>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

function Speakers({ meeting }: { meeting: MeetingDetail }) {
  return (
    <section className="meeting-section">
      <div className="section-label">Speakers</div>
      <div className="meeting-speakers">
        {meeting.speakers.map((s) => (
          <div key={s.label} className="meeting-speaker">
            <span className="meeting-speaker__name">{speakerName(s)}</span>
            <span className="meeting-speaker__source">{s.source ? SOURCE_LABEL[s.source] : 'unknown'}</span>
            <span className="meeting-speaker__time">{durationLabel(s.seconds * 1000)}</span>
            <RenameControl meeting={meeting} speaker={s} />
          </div>
        ))}
        {meeting.speakers.length === 0 && <div className="cfg-empty cfg-empty--flat">No speakers.</div>}
      </div>
      <div className="cfg-field__hint">Renaming teaches taskbot this voice for future meetings. The Doc already in Drive is not changed.</div>
    </section>
  );
}

function Notes({ notes }: { notes: MeetingNotes }) {
  return (
    <section className="meeting-section">
      <div className="section-label">Notes</div>
      <div className="meeting-notes">
        {notes.headline && <p className="meeting-notes__headline">{notes.headline}</p>}
        {notes.summary && <p className="meeting-notes__summary">{notes.summary}</p>}
        {notes.facts.length > 0 && (
          <div>
            <div className="meeting-notes__subhead">Facts</div>
            <ul className="meeting-list">{notes.facts.map((f, i) => <li key={i}>{f}</li>)}</ul>
          </div>
        )}
        {notes.decisions.length > 0 && (
          <div>
            <div className="meeting-notes__subhead">Decisions</div>
            <ul className="meeting-list">{notes.decisions.map((d, i) => <li key={i}>{d}</li>)}</ul>
          </div>
        )}
        {(notes.mentions?.length ?? 0) > 0 && (
          <div>
            <div className="meeting-notes__subhead">Tools and sites mentioned</div>
            <ul className="meeting-list">
              {notes.mentions!.map((m, i) => (
                <li key={i}>
                  {m.url && /^https?:\/\//i.test(m.url)
                    ? <a className="meeting-mention__link" href={m.url} target="_blank" rel="noreferrer">{m.name}</a>
                    : <strong className="meeting-mention__name">{m.name}</strong>}
                  {' – '}{m.said}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}

function ActionItems({ notes }: { notes: MeetingNotes }) {
  if (notes.decisions.length === 0 && notes.actionItems.length === 0) return null;
  return (
    <section className="meeting-section">
      {notes.decisions.length > 0 && (
        <>
          <div className="section-label">Decisions</div>
          <div className="meeting-notes">
            <ul className="meeting-list">
              {notes.decisions.map((d, i) => <li key={i}>{d}</li>)}
            </ul>
          </div>
        </>
      )}
      {notes.actionItems.length > 0 && (
        <>
          <div className="section-label">Actions</div>
          <div className="meeting-notes">
            <ul className="meeting-list">
              {notes.actionItems.map((a, i) => (
                <li key={i}>
                  <span className="meeting-item__owner">{a.mine ? 'You' : a.owner}</span>
                  <span>{a.task}</span>
                  {a.due && <span className="meeting-item__due">due {a.due}</span>}
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </section>
  );
}

function Transcript({ meeting }: { meeting: MeetingDetail }) {
  const names = useMemo(() => new Map(meeting.speakers.map((s) => [s.label, speakerName(s)])), [meeting.speakers]);
  return (
    <section className="meeting-section">
      <div className="meeting-transcript">
        <div className="meeting-transcript__lines">
          {meeting.segments.map((seg, i) => (
            <div key={i} className="meeting-transcript__line">
              <span className="meeting-transcript__time">[{formatTime(seg.start)}]</span>{' '}
              <span className="meeting-transcript__who">{seg.stream === 'mic' ? 'You' : (names.get(seg.speaker) ?? seg.speaker)}:</span>{' '}
              {seg.text}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function RetryControl({ meetingId }: { meetingId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retry = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.retryMeeting(meetingId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="meeting-retry">
      <button type="button" className="cfg-btn cfg-btn--secondary" onClick={retry} disabled={busy}>{busy ? 'Retrying…' : 'Retry'}</button>
      {error && <span className="meeting-retry__error">{error}</span>}
    </span>
  );
}

function DeleteControl({ meetingId, onDeleted }: { meetingId: string; onDeleted: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const del = async () => {
    if (!window.confirm('Delete this meeting? The Google Doc stays in Drive.')) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteMeeting(meetingId);
      onDeleted();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="meeting-retry">
      <button type="button" className="cfg-btn cfg-btn--ghost-danger" onClick={del} disabled={busy}>
        <Glyph name="trash" size={14} />{busy ? 'Deleting…' : 'Delete'}
      </button>
      {error && <span className="meeting-retry__error">{error}</span>}
    </span>
  );
}

type MeetingTab = 'notes' | 'actions' | 'transcript';

function MeetingDetailPane({ id, onBack, onNotFound, onDeleted }: { id: string; onBack?: () => void; onNotFound: () => void; onDeleted: () => void }) {
  const { meeting, error, notFound, refetch } = useMeeting(id);
  const [tab, setTab] = useState<MeetingTab>('notes');
  const [picked, setPicked] = useState(false);
  useEffect(() => { setPicked(false); }, [id]);
  if (!meeting) {
    if (notFound) return (
      <div className="meeting-detail__empty">
        Meeting not found.
        <button type="button" className="link-btn" onClick={onNotFound}>Back to meetings</button>
      </div>
    );
    if (error) return (
      <div className="meeting-detail__empty">
        {error}
        <button type="button" className="link-btn" onClick={refetch}>Try again</button>
      </div>
    );
    return <div className="meeting-detail__empty">Loading…</div>;
  }
  const hasNotes = !!meeting.notes;
  const active: MeetingTab = picked ? tab : hasNotes ? 'notes' : 'transcript';
  const tabs: { id: MeetingTab; label: string }[] = [
    { id: 'notes', label: 'Notes' },
    { id: 'actions', label: `Actions${meeting.notes?.actionItems.length ? ` (${meeting.notes.actionItems.length})` : ''}` },
    { id: 'transcript', label: 'Transcript' },
  ];
  return (
    <div className="meeting-detail">
      <div className="meeting-detail__head">
        {onBack && (
          <button type="button" className="back-btn" onClick={onBack} aria-label="Back to meetings" title="Back to meetings">
            <Glyph name="arrow_left" size={18} opacity={0.8} />
          </button>
        )}
        <div className="meeting-detail__title">{meeting.title || 'Untitled meeting'}</div>
        {meeting.docUrl && <a className="link-btn" href={meeting.docUrl} target="_blank" rel="noreferrer">Open doc</a>}
        <div className="meeting-detail__actions">
          {meeting.status === 'failed' && (
            <>
              {meeting.error && <div className="cfg-error meeting-detail__error">{meeting.error}</div>}
              <RetryControl meetingId={meeting.id} />
            </>
          )}
          <DeleteControl meetingId={meeting.id} onDeleted={onDeleted} />
        </div>
      </div>
      <div className="meeting-tabs" role="tablist" aria-label="Meeting detail sections">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`meeting-tab-${t.id}`}
            aria-selected={active === t.id}
            aria-controls={`meeting-panel-${t.id}`}
            className={`meeting-tabs__item${active === t.id ? ' is-active' : ''}`}
            onClick={() => { setTab(t.id); setPicked(true); }}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="meeting-detail__scroll">
        <div className="meeting-detail__inner">
          <div
            role="tabpanel"
            id={`meeting-panel-${active}`}
            aria-labelledby={`meeting-tab-${active}`}
            className="meeting-tabpanel"
          >
            {active === 'transcript' ? <Transcript meeting={meeting} /> : active === 'notes' ? (
              hasNotes ? <Notes notes={meeting.notes as MeetingNotes} /> : <div className="cfg-empty cfg-empty--flat">No notes were written for this meeting yet.</div>
            ) : (
              hasNotes && (meeting.notes as MeetingNotes).decisions.length + (meeting.notes as MeetingNotes).actionItems.length > 0
                ? <ActionItems notes={meeting.notes as MeetingNotes} />
                : <div className="cfg-empty cfg-empty--flat">No decisions or actions were noted for this meeting yet.</div>
            )}
          </div>
          {meeting.attendees.length > 0 && <Attendees attendees={meeting.attendees} />}
          <Speakers meeting={meeting} />
        </div>
      </div>
    </div>
  );
}

export function MeetingsView() {
  const formFactor = useFormFactor();
  const phone = formFactor === 'phone';
  const meetings = useMeetings();
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const sorted = useMemo(
    () => (meetings ?? []).slice().sort((a, b) => b.startedAt - a.startedAt),
    [meetings],
  );

  const openDetail = (id: string) => {
    setSelectedId(id);
  };
  const backToList = () => {
    setSelectedId(null);
  };
  const list = (
    <div className="meetings-list-pane">
      <header className="meetings-header">
        {phone && (
          <button
            type="button"
            className="back-btn"
            onClick={() => { useStore.getState().set({ mobilePane: 'list' }); useConfigUI.getState().setView('chat'); }}
            aria-label="Back to bots"
            title="Back to bots"
          >
            <Glyph name="arrow_left" size={18} opacity={0.8} />
          </button>
        )}
        <div className="tasks-view__title">Meetings</div>
      </header>
      <div className="meetings-list__scroll">
        <div className="meetings-list__inner">
          {meetings === null ? (
            <div className="cfg-empty">Loading…</div>
          ) : sorted.length === 0 ? (
            <div className="tasks-empty">
              <Glyph name="doc" size={28} opacity={0.35} />
              <div className="tasks-empty__title">No meetings yet</div>
              <div className="tasks-empty__sub">Start one with "python3 -m meetrec start" from the meetrec checkout, or join a Zoom or Meet call and it starts by itself.</div>
            </div>
          ) : (
            <div className="meeting-list">{sorted.map((m) => <MeetingRow key={m.id} m={m} selected={m.id === selectedId} onOpen={() => openDetail(m.id)} />)}</div>
          )}
        </div>
      </div>
    </div>
  );

  const detail = selectedId ? <MeetingDetailPane id={selectedId} onBack={phone ? backToList : undefined} onNotFound={backToList} onDeleted={() => setSelectedId(null)} /> : (
    <div className="meeting-detail__placeholder">Select a meeting</div>
  );

  return (
    <main className="chat meetings-view">
      {phone ? (selectedId ? detail : list) : (
        <>
          {list}
          <div className="meetings-detail-pane">{detail}</div>
        </>
      )}
    </main>
  );
}

export function MeetingsIsland() {
  const view = useConfigUI((s) => s.view);
  const meetings = useMeetings();
  const working = meetings?.filter((m) => m.status !== 'done' && m.status !== 'failed').length ?? 0;
  return (
    <button type="button" className={`sidebar-island${view === 'meetings' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView(view === 'meetings' ? 'chat' : 'meetings')} title="Meetings" aria-pressed={view === 'meetings'}>
      <span className="sidebar-island__icon"><Glyph name="doc" size={18} /></span>
      <span className="sidebar-island__label">Meetings</span>
      {working > 0 && <span className="sidebar-island__count" aria-label={`${working} processing`}>{working}</span>}
    </button>
  );
}
