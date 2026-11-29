import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  AlertTriangle, Check, ChevronDown, ChevronRight, Copy, Eye, FilePen, FilePlus2, FileSearch, FileX2, FolderTree,
  Loader2, Maximize2, Minimize2, RotateCcw, Send, Sparkles, Square, Trash2, Undo2, X,
} from 'lucide-react';
import { FillimMark } from './FillimBrand';
import { Markdown } from './Markdown';
import './saas.css';

interface Activity { id?: string; name: string; path?: string; ok: boolean; summary?: string; running?: boolean }

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  changedFiles?: string[];
  activity?: Activity[];
  turnId?: string;
  undoable?: boolean;
  undone?: boolean;
  error?: boolean;
  stopped?: boolean;
  createdAt?: string;
}

interface StudioChatDrawerProps {
  projectId: string;
  open: boolean;
  onClose: () => void;
  onFilmUpdated: () => void;
  /** Show a link to the film in Studio (film.html#t=12.5, film.html#clip-id). */
  onOpenLink?: (link: string) => void;
}

const STARTER_PROMPTS = [
  'Make a 3-shot kinetic title sequence for my channel intro, about 8 seconds',
  'Look at the film and tell me what reads badly or feels slow',
  'Add a lower third with my name at 2s that slides in and out',
  'Restyle every title in a bold print look with crimson accents',
];

const TOOL_META: Record<string, { label: string; Icon: typeof FilePen }> = {
  list_project_files: { label: 'Listed files', Icon: FolderTree },
  read_project_file: { label: 'Read', Icon: FileSearch },
  edit_project_file: { label: 'Edited', Icon: FilePen },
  write_project_file: { label: 'Wrote', Icon: FilePlus2 },
  delete_project_file: { label: 'Deleted', Icon: FileX2 },
  look_at_film: { label: 'Looked at', Icon: Eye },
};

const api = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/ai-chat`;

/** Read a server-sent event stream from a fetch response, one parsed event at a time. */
async function readEvents(res: Response, onEvent: (event: string, data: any) => void) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut;
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of chunk.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      if (!data.length) continue;
      try { onEvent(event, JSON.parse(data.join('\n'))); } catch { /* skip a malformed event */ }
    }
  }
}

function ActivityList({ items, live }: { items: Activity[]; live?: boolean }) {
  const [openList, setOpenList] = useState(Boolean(live));
  useEffect(() => { if (live) setOpenList(true); }, [live]);
  if (!items.length) return null;
  const failed = items.filter((a) => !a.ok && !a.running).length;
  const Chevron = openList ? ChevronDown : ChevronRight;
  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={() => setOpenList((v) => !v)}
        className="flex items-center gap-1 text-[11.5px] font-semibold text-[#4a4744] hover:text-[#191918]"
        aria-expanded={openList}
      >
        <Chevron size={12} />
        {items.length} step{items.length === 1 ? '' : 's'}
        {failed > 0 && <span className="text-[#a61f14]"> · {failed} retried</span>}
      </button>
      {openList && (
        <ul className="mt-1 space-y-0.5 border-l border-[#191918]/15 pl-2.5">
          {items.map((a, i) => {
            const meta = TOOL_META[a.name] ?? { label: a.name, Icon: FileSearch };
            return (
              <li key={a.id ?? i} className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-[#3b3936]">
                {a.running
                  ? <Loader2 size={11} className="shrink-0 animate-spin text-[#087774]" />
                  : a.ok
                    ? <meta.Icon size={11} className="shrink-0 text-[#087774]" />
                    : <AlertTriangle size={11} className="shrink-0 text-[#ca281b]" />}
                <span className="shrink-0">{meta.label}</span>
                {a.path && <span className="fillim-mono truncate text-[#191918]">{a.path}</span>}
                {a.summary && !a.ok && <span className="truncate text-[#a61f14]" title={a.summary}>· {a.summary}</span>}
                {a.summary && a.ok && a.name === 'look_at_film' && <span className="truncate text-[#4a4744]">· {a.summary}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1400);
        }).catch(() => {});
      }}
      className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[#4a4744] hover:bg-[#191918]/[0.06] hover:text-[#191918]"
      aria-label="Copy reply"
    >
      {copied ? <Check size={11} /> : <Copy size={11} />}
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

export function StudioChatDrawer({ projectId, open, onClose, onFilmUpdated, onOpenLink }: StudioChatDrawerProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [wide, setWide] = useState(() => localStorage.getItem('fillim.director.wide') === '1');
  const [input, setInput] = useState('');
  const [error, setError] = useState<{ text: string; upgrade?: boolean } | null>(null);
  const [live, setLive] = useState<{ text: string; status: string; activity: Activity[]; changed: string[] } | null>(null);
  const [undoing, setUndoing] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stickRef = useRef(true);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    fetch(api(projectId), { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data: { enabled?: boolean; messages?: ChatMessage[] }) => {
        if (!alive) return;
        setEnabled(data.enabled !== false);
        setMessages(Array.isArray(data.messages) ? data.messages : []);
        setError(null);
      })
      .catch(() => { if (alive) setError({ text: 'Could not load the Director chat.' }); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [projectId, open]);

  /* stop a running turn when the panel closes or the project changes */
  useEffect(() => () => abortRef.current?.abort(), [projectId]);

  useEffect(() => { localStorage.setItem('fillim.director.wide', wide ? '1' : '0'); }, [wide]);

  /* follow the reply as it streams, unless the person scrolled up to read */
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, live, open]);

  /* grow the composer with its text, up to a limit */
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [input]);

  /* many writes in a row refresh Studio once */
  const refreshSoon = useCallback(() => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => onFilmUpdated(), 250);
  }, [onFilmUpdated]);

  const sendPrompt = useCallback(async (text: string) => {
    const clean = text.trim();
    if (!clean || sending) return;
    setError(null);
    setSending(true);
    setInput('');
    stickRef.current = true;
    setMessages((prev) => [...prev, { id: `tmp_${Date.now()}`, role: 'user', content: clean }]);
    setLive({ text: '', status: 'Starting', activity: [], changed: [] });
    const controller = new AbortController();
    abortRef.current = controller;
    let changedAny = false;
    try {
      const res = await fetch(api(projectId), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({ prompt: clean }),
        signal: controller.signal,
      });
      if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) {
        const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
        setError({ text: data.error || `The Director could not run (HTTP ${res.status}).`, upgrade: res.status === 402 || data.code === 'no-credits' });
        setMessages((prev) => prev.filter((m) => !m.id.startsWith('tmp_')));
        setInput(clean);
        return;
      }
      await readEvents(res, (event, data) => {
        if (event === 'text') setLive((l) => l && { ...l, text: l.text + String(data.delta ?? ''), status: 'Writing' });
        else if (event === 'thinking') setLive((l) => l && { ...l, status: 'Thinking' });
        else if (event === 'status') setLive((l) => l && { ...l, status: String(data.text ?? '') });
        else if (event === 'tool') {
          setLive((l) => {
            if (!l) return l;
            const activity = [...l.activity];
            const idx = activity.findIndex((a) => a.id === data.id);
            const item: Activity = { id: data.id, name: data.name, path: data.path, ok: data.status !== 'error', summary: data.summary, running: data.status === 'start' };
            if (idx >= 0) activity[idx] = item; else activity.push(item);
            const meta = TOOL_META[data.name];
            /* text written before a tool call is the model narrating its plan: keep it, break the paragraph */
            const textOut = data.status === 'start' && l.text && !l.text.endsWith('\n\n') ? `${l.text}\n\n` : l.text;
            return { ...l, text: textOut, activity, status: data.status === 'start' ? `${meta?.label ?? data.name}${data.path ? ` ${data.path}` : ''}` : l.status };
          });
        } else if (event === 'files') {
          changedAny = true;
          setLive((l) => l && { ...l, changed: data.files ?? l.changed });
          refreshSoon();
        } else if (event === 'done') {
          if (Array.isArray(data.messages)) setMessages(data.messages);
          if (data.changedFiles?.length) changedAny = true;
        } else if (event === 'error') {
          setError({ text: String(data.message ?? 'The Director hit an error.') });
        }
      });
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') setError({ text: err instanceof Error ? err.message : 'Request failed.' });
      /* after Stop the server saves the turn; read it back so the transcript and undo match */
      const data = await fetch(api(projectId), { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
      if (data && Array.isArray(data.messages)) setMessages(data.messages);
    } finally {
      abortRef.current = null;
      setSending(false);
      setLive(null);
      if (changedAny) onFilmUpdated();
      textareaRef.current?.focus();
    }
  }, [onFilmUpdated, projectId, refreshSoon, sending]);

  const stop = () => abortRef.current?.abort();

  const undoTurn = async (turnId: string) => {
    if (sending || undoing) return;
    setUndoing(turnId);
    setError(null);
    try {
      const res = await fetch(api(projectId), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'undo', turnId }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; messages?: ChatMessage[] };
      if (!res.ok) { setError({ text: data.error || 'Could not undo that turn.' }); return; }
      if (Array.isArray(data.messages)) setMessages(data.messages);
      onFilmUpdated();
    } catch (err) {
      setError({ text: err instanceof Error ? err.message : 'Could not undo that turn.' });
    } finally {
      setUndoing(null);
    }
  };

  const resetChat = async () => {
    if (sending) return;
    if (messages.length && !window.confirm('Clear this chat? Your film is kept; only the conversation and its undo steps go.')) return;
    try {
      const res = await fetch(api(projectId), { method: 'DELETE' });
      if (res.ok) { setMessages([]); setError(null); }
    } catch { /* ignore */ }
  };

  const retryLast = () => {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    if (lastUser) void sendPrompt(lastUser.content);
  };

  if (!open) return null;

  const handleSubmit = (e: FormEvent) => { e.preventDefault(); void sendPrompt(input); };
  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void sendPrompt(input); }
    if (e.key === 'Escape' && sending) { e.preventDefault(); stop(); }
  };
  const latestUndoable = [...messages].reverse().find((m) => m.role === 'assistant' && m.undoable && !m.undone)?.turnId;
  const lastMessage = messages[messages.length - 1];

  return (
    <aside
      data-studio-host-panel
      aria-label="Fillim AI Director"
      className={`fillim-saas flex h-full shrink-0 flex-col border-l border-[#191918] bg-[#f6eae6] text-[#191918] ${wide ? 'w-[min(560px,48vw)]' : 'w-[340px] sm:w-[384px]'}`}
    >
      <div className="flex items-center justify-between border-b border-[#191918] bg-[#fbf4f1] px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <FillimMark size={20} />
          <div>
            <div className="flex items-center gap-1.5 text-[13.5px] font-bold leading-tight">
              <span>AI Director</span>
              <span className={`inline-flex h-2 w-2 rounded-full ${sending ? 'animate-pulse bg-[#ca281b]' : enabled ? 'bg-[#087774]' : 'bg-[#4a4744]'}`} />
            </div>
            <div className="fillim-mono text-[11px] text-[#4a4744]">{sending ? (live?.status || 'Working') : 'Edits your film live · undo any turn'}</div>
          </div>
        </div>
        <div className="flex items-center gap-0.5">
          <button type="button" onClick={() => setWide((w) => !w)} title={wide ? 'Narrow panel' : 'Widen panel'} aria-label={wide ? 'Narrow panel' : 'Widen panel'}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[#4a4744] hover:bg-[#191918]/[0.07] hover:text-[#191918]">
            {wide ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
          <button type="button" onClick={() => void resetChat()} disabled={sending} title="Clear chat" aria-label="Clear chat"
            className="flex h-7 w-7 items-center justify-center rounded-md text-[#4a4744] hover:bg-[#191918]/[0.07] hover:text-[#191918] disabled:opacity-40">
            <Trash2 size={14} />
          </button>
          <button type="button" onClick={onClose} title="Close" aria-label="Close AI Director"
            className="flex h-7 w-7 items-center justify-center rounded-md text-[#4a4744] hover:bg-[#191918]/[0.07] hover:text-[#191918]">
            <X size={15} />
          </button>
        </div>
      </div>

      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
        className="flex-1 space-y-3 overflow-y-auto px-3.5 py-3.5"
        aria-live="polite"
      >
        {loading ? (
          <div className="flex items-center gap-2 py-6 text-[13px] text-[#4a4744]">
            <Loader2 size={14} className="animate-spin" /> Loading chat
          </div>
        ) : messages.length === 0 && !sending ? (
          <div className="space-y-3 py-2">
            <div className="text-[14px] font-bold leading-snug">Tell the Director what to make or change.</div>
            <p className="text-[12.5px] leading-relaxed text-[#3b3936]">
              It writes each shot as an HTML page, cuts them into your timeline, looks at the frames, and fixes what it sees.
              Every turn can be undone.
            </p>
            <div className="space-y-1.5 pt-1">
              {STARTER_PROMPTS.map((chip) => (
                <button key={chip} type="button" onClick={() => void sendPrompt(chip)} disabled={!enabled}
                  className="flex w-full items-start gap-2 rounded-lg border border-[#191918]/25 bg-[#fbf4f1] px-2.5 py-2 text-left text-[12.5px] font-medium hover:border-[#191918] hover:bg-[#fffaf8] disabled:opacity-50">
                  <Sparkles size={13} className="mt-[2px] shrink-0 text-[#087774]" />
                  <span>{chip}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg) => msg.role === 'user' ? (
            <div key={msg.id} className="ml-8 whitespace-pre-wrap break-words rounded-xl bg-[#191918] px-3.5 py-2.5 text-[13.5px] leading-relaxed text-[#f6eae6]">
              {msg.content}
            </div>
          ) : (
            <div key={msg.id} className={`rounded-xl border bg-[#fbf4f1] px-3.5 py-2.5 text-[13.5px] leading-relaxed ${msg.error ? 'border-[#ca281b]' : 'border-[#191918]/20'} ${msg.undone ? 'opacity-60' : ''}`}>
              {msg.activity && msg.activity.length > 0 && <ActivityList items={msg.activity} />}
              <Markdown text={msg.content} onFilmLink={onOpenLink} />
              {msg.changedFiles && msg.changedFiles.length > 0 && (
                <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-[#191918]/10 pt-2">
                  {msg.changedFiles.map((f) => (
                    <button key={f} type="button" onClick={() => onOpenLink?.(f)} title={`Show ${f}`}
                      className={`fillim-mono rounded border px-1.5 py-0.5 text-[11px] font-medium ${msg.undone ? 'border-[#4a4744]/40 text-[#4a4744] line-through' : 'border-[#087774]/50 bg-[#087774]/10 text-[#075d5b] hover:bg-[#087774]/20'}`}>
                      {f}
                    </button>
                  ))}
                </div>
              )}
              <div className="mt-1.5 flex items-center gap-1">
                <CopyButton text={msg.content} />
                {msg.undoable && !msg.undone && msg.turnId && (
                  <button type="button" onClick={() => void undoTurn(msg.turnId!)} disabled={sending || undoing !== null}
                    title={msg.turnId === latestUndoable ? 'Put every file this turn changed back' : 'Put back the files this turn changed (later turns may have changed them too)'}
                    className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[#4a4744] hover:bg-[#191918]/[0.06] hover:text-[#191918] disabled:opacity-40">
                    {undoing === msg.turnId ? <Loader2 size={11} className="animate-spin" /> : <Undo2 size={11} />}
                    Undo changes
                  </button>
                )}
                {msg.undone && <span className="px-1.5 text-[11px] text-[#4a4744]">Changes undone</span>}
                {msg === lastMessage && (msg.error || msg.stopped) && !sending && (
                  <button type="button" onClick={retryLast}
                    className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[#4a4744] hover:bg-[#191918]/[0.06] hover:text-[#191918]">
                    <RotateCcw size={11} /> Retry
                  </button>
                )}
              </div>
            </div>
          ))
        )}

        {live && (
          <div className="rounded-xl border border-[#191918]/20 bg-[#fbf4f1] px-3.5 py-2.5 text-[13.5px] leading-relaxed">
            <ActivityList items={live.activity} live />
            {live.text ? <Markdown text={live.text} onFilmLink={onOpenLink} /> : null}
            <div className="mt-1.5 flex items-center gap-2 text-[12px] text-[#4a4744]">
              <Loader2 size={12} className="animate-spin text-[#ca281b]" />
              <span className="truncate">{live.status || 'Working'}…</span>
            </div>
          </div>
        )}

        {!enabled && (
          <div className="rounded-xl border border-[#ca281b] bg-[#ca281b]/10 px-3 py-2 text-[12.5px] font-medium text-[#8f180e]">
            The AI Director is not set up on this server yet.
          </div>
        )}

        {error && (
          <div role="alert" className="rounded-xl border border-[#ca281b] bg-[#ca281b]/10 px-3 py-2 text-[12.5px] font-medium text-[#8f180e]">
            {error.text}
            {error.upgrade && (
              <a href="/#pricing" className="ml-1 underline underline-offset-2">See plans</a>
            )}
          </div>
        )}
      </div>

      <form onSubmit={handleSubmit} className="border-t border-[#191918] bg-[#fbf4f1] p-3">
        <div className="flex items-end gap-2 rounded-lg border border-[#191918] bg-[#f6eae6] p-1.5 focus-within:border-[#087774] focus-within:ring-2 focus-within:ring-[#087774]/25">
          <textarea
            ref={textareaRef}
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={sending ? 'Working… press Esc to stop' : 'Describe a shot, a fix, or a whole cut…'}
            disabled={!enabled}
            aria-label="Message the AI Director"
            className="max-h-[180px] min-h-[44px] flex-1 resize-none bg-transparent px-1.5 py-1 text-[13.5px] text-[#191918] placeholder-[#6b6764] outline-none disabled:opacity-60"
          />
          {sending ? (
            <button type="button" onClick={stop} aria-label="Stop the Director" title="Stop (Esc)"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-[#191918] text-[#f6eae6] hover:bg-[#3b3936]">
              <Square size={13} fill="currentColor" />
            </button>
          ) : (
            <button type="submit" disabled={!input.trim() || !enabled} aria-label="Send to the AI Director"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-[#ca281b] text-[#fffaf8] hover:bg-[#a61f14] disabled:cursor-not-allowed disabled:opacity-40">
              <Send size={14} />
            </button>
          )}
        </div>
        <div className="mt-1.5 flex justify-between px-0.5 text-[10.5px] text-[#6b6764]">
          <span>Enter to send · Shift+Enter for a new line</span>
          <span>1 credit per turn</span>
        </div>
      </form>
    </aside>
  );
}
