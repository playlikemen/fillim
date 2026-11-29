// @ts-check
/**
 * Fillim AI Director: the agent behind Studio's chat panel.
 *
 * One turn = one streamed Claude tool loop over the active project folder. It reads and edits film.html and the
 * project's shot pages, can look at a rendered frame of the film, and streams what it is doing (text, tool calls,
 * files written) to the browser as it happens. Every file a turn touches is snapshotted first, so the whole turn can be
 * undone from the chat. ANTHROPIC_API_KEY is tried first, then the Neon AI Gateway when it is configured.
 */
import dns from 'node:dns';
import net from 'node:net';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';

dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamilyAttemptTimeout(5000);

const CHAT_DIR = '.film/chat';
const CHAT_FILE = 'director.json';
const UNDO_DIR = 'undo';
const DEFAULT_MODEL = 'claude-opus-5-5';
const DEFAULT_EFFORT = 'high';
const MAX_TOOL_TURNS = 30;
const MAX_HISTORY_MESSAGES = 24;
const MAX_STORED_MESSAGES = 80;
const MAX_READ_BYTES = 160_000;
const MAX_WRITE_BYTES = 400_000;
const MAX_OUTPUT_TOKENS = 64_000;
const LOOK_TIMEOUT_MS = 120_000;

/** @typedef {{ type: 'status', text: string }
 *   | { type: 'text', delta: string }
 *   | { type: 'thinking', delta: string }
 *   | { type: 'tool', id: string, name: string, path?: string, status: 'start' | 'done' | 'error', summary?: string }
 *   | { type: 'files', files: string[] }} DirectorEvent */

/** @typedef {{ name: string, path?: string, ok: boolean, summary?: string }} Activity */

/** Read an env var, falling back to the repo's .env.local / .env when run outside systemd.
 * @param {string} name
 */
function readEnvVar(name) {
  const direct = process.env[name]?.trim();
  if (direct) return direct;
  const candidates = [
    resolve(process.cwd(), '../../.env.local'),
    resolve(process.cwd(), '../../.env'),
    resolve(process.cwd(), '.env.local'),
    resolve(process.cwd(), '.env'),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const txt = readFileSync(file, 'utf8');
      const m = txt.match(new RegExp(`^${name}=(.+)$`, 'm'));
      if (m?.[1]) return m[1].trim().replace(/^["']|["']$/g, '');
    } catch { /* ignore */ }
  }
  return '';
}

export function aiChatConfigured() {
  return Boolean(
    readEnvVar('ANTHROPIC_API_KEY')
    || (readEnvVar('NEON_AI_GATEWAY_BASE_URL') && readEnvVar('NEON_AI_GATEWAY_TOKEN')),
  );
}

/* ── system prompt: stable text, so prompt caching holds across turns and projects ── */

/** The film-making manual OpenFilm ships for its agents, without its frontmatter and CLI-only section. */
function filmManual() {
  try {
    const raw = readFileSync(new URL('../../../manual/film/SKILL.md', import.meta.url), 'utf8');
    return raw
      .replace(/^---[\s\S]*?---\s*/, '')
      .replace(/## Seeing it[\s\S]*$/, '')
      .trim();
  } catch {
    return '';
  }
}

const DIRECTOR_SYSTEM_PROMPT = `You are the Fillim AI Director, the editor's assistant inside Fillim Studio, a browser video editor where every shot is an HTML page and the timeline is film.html. The person is beside you in Studio: they watch the film play live as you change files, and they can trim, move and restyle clips themselves at any moment.

# How you work
- Before changing a file, read it. The person may have edited it seconds ago. Change only what the request needs.
- Prefer edit_project_file for changes to an existing file. Use write_project_file for a new file or when most of a file changes.
- After writing or changing a shot, use look_at_film on a moment it shows when the picture matters (layout, legibility, overlap). Fix what you see. One or two looks are usually enough.
- Every turn is snapshotted, and the person can undo it from the chat. Still, do not delete files unless asked or unless you just replaced them.
- Pages must have no network dependencies: no CDNs, no remote fonts or images. Installed fonts differ between machines (the render server may substitute a named font), so for a typeface that matters, put the font file in assets/ and load it with @font-face; otherwise use generic families (sans-serif, serif, monospace) and design for them.
- Default look, unless the person or the project already has one: clean, high-contrast print style on #f6eae6 paper, #161615 ink, accents #ca281b crimson, #087774 teal, #193885 cobalt. Big type that reads at 1920x1080. Avoid generic purple gradients and stock glow effects.
- If a request is ambiguous and a wrong guess would waste real work, ask one short question instead of guessing. Otherwise act.

# How you reply
- Write in GitHub Markdown. The chat renders headings, lists, bold, inline code, fenced code blocks, tables and links.
- Be brief: say what you changed and where, in a few lines or a short list. Name files in backticks. Point at moments as film.html#t=12.5 or clips as film.html#clip-id.
- Do not paste whole files into the reply; the files are already saved. Show a short snippet only when it helps the person decide something.
- End with one useful next step only when there is an obvious one.

# The OpenFilm format (Fillim's engine)

${filmManual()}`;

/* ── tools ── */

/** @type {Array<Anthropic.Beta.BetaTool>} */
const BASE_TOOLS = [
  {
    name: 'list_project_files',
    description: 'List every file in the project folder with its size in bytes (film.html, shot pages, CSS, assets). Dot folders are hidden.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'read_project_file',
    description: 'Read a text file in the project (film.html, a shot page, CSS, SVG, VTT). Returns its full content. Read a file right before changing it.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path relative to the project folder, e.g. film.html or shots/title.html' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_project_file',
    description: 'Replace one exact piece of text in an existing project file. old_string must match the file exactly (whitespace included) and occur exactly once, unless replace_all is true. Preferred for small changes: it is faster and leaves the rest of the file untouched.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the project folder' },
        old_string: { type: 'string', description: 'Exact text to replace' },
        new_string: { type: 'string', description: 'Text to put in its place' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence instead of exactly one' },
      },
      required: ['path', 'old_string', 'new_string'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_project_file',
    description: 'Create a file, or overwrite one with new full content (a new shot page, a rewritten film.html). Parent folders are created.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the project folder' },
        content: { type: 'string', description: 'The complete file content' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_project_file',
    description: 'Delete a file the film no longer uses. Remove it from film.html first. film.html itself cannot be deleted.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path relative to the project folder' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'look_at_film',
    description: 'Render the film (or one shot page) in a headless browser exactly as export would, and return the picture with any problems found (missing files, a frame that differs for the same t, errors). "at" is a time in seconds ("4.5") for one full-size frame, or a range ("2-6") for a contact sheet of that stretch. Takes several seconds; use it to check layout after you change a shot.',
    input_schema: {
      type: 'object',
      properties: {
        at: { type: 'string', description: 'A time in seconds like "4.5", or a range like "2-6"' },
        page: { type: 'string', description: 'Optional: a shot page to look at on its own instead of film.html, e.g. shots/title.html (its own t)' },
      },
      required: ['at'],
      additionalProperties: false,
    },
  },
];

/** Tools as sent: eager input streaming only on the direct API (proxies may reject the field). @param {boolean} direct */
function toolsFor(direct) {
  return BASE_TOOLS.map((tool, i) => ({
    ...tool,
    ...(direct ? { eager_input_streaming: true } : {}),
    ...(i === BASE_TOOLS.length - 1 ? { cache_control: { type: /** @type {const} */ ('ephemeral') } } : {}),
  }));
}

/** Check a tool call's input against its schema (eager streaming means the API no longer validates it).
 * @param {string} name @param {unknown} input
 * @returns {string | null} what is wrong, or null
 */
function invalidInput(name, input) {
  const tool = BASE_TOOLS.find((t) => t.name === name);
  if (!tool) return `Unknown tool: ${name}`;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'Tool input must be a JSON object.';
  const obj = /** @type {Record<string, unknown>} */ (input);
  const schema = /** @type {{ properties: Record<string, { type: string }>, required?: string[] }} */ (tool.input_schema);
  for (const key of schema.required ?? []) {
    if (!(key in obj)) return `Missing required field "${key}". The input may have been cut off: send it again, or use a smaller edit.`;
  }
  for (const [key, value] of Object.entries(obj)) {
    const prop = schema.properties[key];
    if (!prop) return `Unknown field "${key}".`;
    if (typeof value !== prop.type) return `Field "${key}" must be a ${prop.type}.`;
  }
  return null;
}

/** @param {string} root @param {unknown} rel */
function resolveSafePath(root, rel) {
  const clean = String(rel ?? '').trim().replace(/^\.\//, '').replace(/^[/\\]+/, '');
  if (!clean || clean.includes('\0')) throw new Error('Invalid file path.');
  const base = resolve(root);
  const full = resolve(base, clean);
  if (full === base || !full.startsWith(base + sep)) throw new Error('Path escapes the project folder.');
  const relOut = relative(base, full);
  const firstSeg = relOut.split(sep)[0];
  if (firstSeg.startsWith('.') || firstSeg === 'node_modules') throw new Error('That folder belongs to the tools and cannot be touched.');
  return { full, rel: relOut.replace(/\\/g, '/') };
}

/** @param {string} root @returns {Array<{ path: string, bytes: number }>} */
function listFilesRecursive(root) {
  const base = resolve(root);
  /** @type {Array<{ path: string, bytes: number }>} */
  const out = [];
  /** @type {(dir: string, depth: number) => void} */
  const walk = (dir, depth) => {
    if (depth > 5 || out.length >= 300) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) walk(abs, depth + 1);
      else if (ent.isFile()) {
        try { out.push({ path: relative(base, abs).replace(/\\/g, '/'), bytes: statSync(abs).size }); } catch { /* ignore */ }
      }
    }
  };
  walk(base, 0);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/* ── history and undo ── */

/** @param {string} projectRoot @returns {Array<Record<string, any>>} */
export function loadChatHistory(projectRoot) {
  const file = join(projectRoot, CHAT_DIR, CHAT_FILE);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** @param {string} projectRoot @param {unknown[]} messages */
export function saveChatHistory(projectRoot, messages) {
  const dir = join(projectRoot, CHAT_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, CHAT_FILE), JSON.stringify(messages.slice(-MAX_STORED_MESSAGES), null, 2));
  if (messages.length === 0) rmSync(join(dir, UNDO_DIR), { recursive: true, force: true });
}

/** @param {string} projectRoot @param {string} turnId */
const undoFile = (projectRoot, turnId) => join(projectRoot, CHAT_DIR, UNDO_DIR, `${turnId.replace(/[^a-z0-9_-]/gi, '')}.json`);

/**
 * Put back every file one Director turn changed, as it was before the turn.
 * @param {string} projectRoot @param {string} turnId
 * @returns {{ messages: Array<Record<string, any>>, restored: string[] }}
 */
export function undoDirectorTurn(projectRoot, turnId) {
  const file = undoFile(projectRoot, String(turnId ?? ''));
  if (!turnId || !existsSync(file)) throw new Error('Nothing to undo for that message.');
  /** @type {Record<string, string | null>} */
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  const restored = [];
  for (const [rel, before] of Object.entries(snapshot)) {
    const { full } = resolveSafePath(projectRoot, rel);
    if (before === null) rmSync(full, { force: true });
    else {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, before, 'utf8');
    }
    restored.push(rel);
  }
  rmSync(file, { force: true });
  const history = loadChatHistory(projectRoot).map((m) => (m.turnId === turnId ? { ...m, undone: true } : m));
  saveChatHistory(projectRoot, history);
  return { messages: history, restored };
}

/* ── Claude ── */

/** The ways to reach Claude, best first. */
function claudeTargets() {
  const anthropicKey = readEnvVar('ANTHROPIC_API_KEY');
  const anthropicBase = readEnvVar('ANTHROPIC_BASE_URL').replace(/\/+$/, '');
  const gwBase = readEnvVar('NEON_AI_GATEWAY_BASE_URL').replace(/\/+$/, '');
  const gwToken = readEnvVar('NEON_AI_GATEWAY_TOKEN');
  /** @type {Array<{ name: string, direct: boolean, client: Anthropic }>} */
  const targets = [];
  if (anthropicKey) {
    targets.push({
      name: 'anthropic',
      direct: !anthropicBase || anthropicBase === 'https://api.anthropic.com',
      client: new Anthropic({ apiKey: anthropicKey, ...(anthropicBase ? { baseURL: anthropicBase } : {}), maxRetries: 2 }),
    });
  }
  if (gwBase && gwToken) {
    targets.push({
      name: 'gateway',
      direct: false,
      client: new Anthropic({
        apiKey: gwToken,
        baseURL: `${gwBase}/anthropic`,
        defaultHeaders: { authorization: `Bearer ${gwToken}` },
        maxRetries: 2,
      }),
    });
  }
  if (targets.length === 0) throw new Error('AI Director is not configured. Add ANTHROPIC_API_KEY to the server environment.');
  return targets;
}

/** @param {unknown} err */
const isAbort = (err) => err instanceof Anthropic.APIUserAbortError || (err instanceof Error && err.name === 'AbortError');

/** @param {unknown} err */
function errorText(err) {
  if (err instanceof Anthropic.APIError && err.status) return `${err.status} ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/* ── one tool call ── */

/**
 * @param {string} projectRoot
 * @param {string} name
 * @param {Record<string, any>} input
 * @param {{ changed: Set<string>, snapshot: Record<string, string | null>, signal?: AbortSignal }} turn
 * @returns {Promise<{ content: string | Array<Anthropic.Beta.BetaTextBlockParam | Anthropic.Beta.BetaImageBlockParam>, summary: string, path?: string }>}
 */
async function runTool(projectRoot, name, input, turn) {
  /** Remember a file as it was before this turn first touches it. @param {string} full @param {string} rel */
  const remember = (full, rel) => {
    if (rel in turn.snapshot) return;
    turn.snapshot[rel] = existsSync(full) ? readFileSync(full, 'utf8') : null;
  };

  if (name === 'list_project_files') {
    const files = listFilesRecursive(projectRoot);
    return { content: JSON.stringify({ files }), summary: `${files.length} files` };
  }
  if (name === 'read_project_file') {
    const { full, rel } = resolveSafePath(projectRoot, input.path);
    if (!existsSync(full)) throw new Error(`File not found: ${rel}`);
    const raw = readFileSync(full);
    const truncated = raw.length > MAX_READ_BYTES;
    const text = raw.subarray(0, MAX_READ_BYTES).toString('utf8');
    return {
      content: truncated ? `${text}\n\n[truncated: file is ${raw.length} bytes, showing the first ${MAX_READ_BYTES}]` : text,
      summary: `${raw.length} bytes`,
      path: rel,
    };
  }
  if (name === 'edit_project_file') {
    const { full, rel } = resolveSafePath(projectRoot, input.path);
    if (!existsSync(full)) throw new Error(`File not found: ${rel}. Use write_project_file to create it.`);
    const before = readFileSync(full, 'utf8');
    const oldStr = String(input.old_string);
    const newStr = String(input.new_string);
    if (!oldStr) throw new Error('old_string is empty.');
    const count = before.split(oldStr).length - 1;
    if (count === 0) throw new Error(`old_string was not found in ${rel}. Read the file again and copy the text exactly.`);
    if (count > 1 && !input.replace_all) throw new Error(`old_string occurs ${count} times in ${rel}. Add surrounding text so it is unique, or set replace_all.`);
    const after = input.replace_all ? before.split(oldStr).join(newStr) : before.replace(oldStr, () => newStr);
    if (Buffer.byteLength(after, 'utf8') > MAX_WRITE_BYTES) throw new Error(`${rel} would exceed ${MAX_WRITE_BYTES} bytes.`);
    remember(full, rel);
    writeFileSync(full, after, 'utf8');
    turn.changed.add(rel);
    return { content: `Edited ${rel} (${input.replace_all ? count : 1} replacement${count > 1 && input.replace_all ? 's' : ''}).`, summary: 'edited', path: rel };
  }
  if (name === 'write_project_file') {
    const { full, rel } = resolveSafePath(projectRoot, input.path);
    const content = String(input.content);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_WRITE_BYTES) throw new Error(`${rel} exceeds the ${MAX_WRITE_BYTES} byte limit. Split it into smaller files.`);
    const existed = existsSync(full);
    remember(full, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
    turn.changed.add(rel);
    return { content: `${existed ? 'Overwrote' : 'Created'} ${rel} (${bytes} bytes).`, summary: existed ? 'rewritten' : 'created', path: rel };
  }
  if (name === 'delete_project_file') {
    const { full, rel } = resolveSafePath(projectRoot, input.path);
    if (rel === 'film.html') throw new Error('film.html cannot be deleted.');
    if (!existsSync(full)) return { content: `${rel} was already gone.`, summary: 'not found', path: rel };
    if (statSync(full).isDirectory()) throw new Error(`${rel} is a folder; delete its files one by one.`);
    remember(full, rel);
    rmSync(full, { force: true });
    turn.changed.add(rel);
    return { content: `Deleted ${rel}.`, summary: 'deleted', path: rel };
  }
  if (name === 'look_at_film') {
    const at = String(input.at).trim();
    if (!/^\d+(\.\d+)?(-\d+(\.\d+)?)?$/.test(at)) throw new Error('"at" must be seconds like "4.5" or a range like "2-6".');
    const page = input.page ? resolveSafePath(projectRoot, input.page) : null;
    if (page && !existsSync(page.full)) throw new Error(`File not found: ${page.rel}`);
    const target = page ? page.full : projectRoot;
    const { look } = await import('../../../src/look.mjs');
    /** @type {{ ok: boolean, lines: string[], files: string[] }} */
    const result = await Promise.race([
      look([target, at], { root: projectRoot }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Looking took too long; try a single moment.')), LOOK_TIMEOUT_MS)),
    ]);
    const notes = (result.lines ?? []).join('\n').replaceAll(projectRoot + sep, '').trim();
    /** @type {Array<Anthropic.Beta.BetaTextBlockParam | Anthropic.Beta.BetaImageBlockParam>} */
    const blocks = [{ type: 'text', text: notes || (result.ok ? 'No problems found.' : 'Look failed.') }];
    const image = (result.files ?? []).find((f) => /\.(jpe?g|png|webp)$/i.test(f));
    if (image && existsSync(image)) {
      const mediaType = /\.png$/i.test(image) ? 'image/png' : /\.webp$/i.test(image) ? 'image/webp' : 'image/jpeg';
      blocks.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data: readFileSync(image).toString('base64') } });
    }
    return { content: blocks, summary: `${page ? page.rel : 'film'} @ ${at}s${result.ok ? '' : ' (problems)'}`, path: page?.rel ?? 'film.html' };
  }
  throw new Error(`Unknown tool: ${name}`);
}

/* ── one turn ── */

/**
 * Run a Director turn: stream a Claude tool loop over the project, persist the transcript and an undo snapshot.
 * @param {{
 *   project: { id: string, name: string, path: string },
 *   prompt: string,
 *   onFilesChanged?: (files: string[]) => void,
 *   onEvent?: (event: DirectorEvent) => void,
 *   signal?: AbortSignal,
 * }} opts
 */
export async function runProjectDirectorChat({ project, prompt, onFilesChanged, onEvent, signal }) {
  const cleanPrompt = String(prompt ?? '').trim();
  if (!cleanPrompt) throw new Error('Write what you want the Director to do.');
  const emit = (/** @type {DirectorEvent} */ e) => { try { onEvent?.(e); } catch { /* client gone */ } };

  const history = loadChatHistory(project.path);
  /** @type {Anthropic.Beta.BetaMessageParam[]} */
  const priorTurns = [];
  for (const m of history.slice(-MAX_HISTORY_MESSAGES)) {
    let text = String(m.content ?? '').trim();
    if (!text) continue;
    if (m.role === 'assistant' && Array.isArray(m.changedFiles) && m.changedFiles.length) {
      text += `\n\n[Files changed this turn: ${m.changedFiles.join(', ')}${m.undone ? ' (the person undid this turn: those changes are reverted)' : ''}]`;
    }
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const last = priorTurns[priorTurns.length - 1];
    if (last && last.role === role) last.content = `${last.content}\n\n${text}`;
    else priorTurns.push({ role, content: text });
  }
  while (priorTurns.length && priorTurns[0].role !== 'user') priorTurns.shift();
  if (priorTurns.length && priorTurns[priorTurns.length - 1].role === 'user') priorTurns.pop();

  const files = listFilesRecursive(project.path);
  const filesSummary = files.map((f) => f.path).join(', ') || '(empty folder)';
  const contextualUserMsg = `<project name="${project.name.replace(/"/g, "'")}" files="${files.length}">\n${filesSummary}\n</project>\n\n${cleanPrompt}`;

  /** @type {Anthropic.Beta.BetaMessageParam[]} */
  const apiMessages = [...priorTurns, { role: 'user', content: contextualUserMsg }];
  const turn = { changed: new Set(/** @type {string[]} */ ([])), snapshot: /** @type {Record<string, string | null>} */ ({}), signal };
  /** @type {Activity[]} */
  const activity = [];
  const model = readEnvVar('FILLIM_CHAT_MODEL') || readEnvVar('ANTHROPIC_MODEL') || DEFAULT_MODEL;
  const effort = /** @type {'low' | 'medium' | 'high' | 'xhigh' | 'max'} */ (readEnvVar('FILLIM_CHAT_EFFORT') || DEFAULT_EFFORT);
  const targets = claudeTargets();
  let targetIndex = 0;
  let finalReply = '';
  let stopped = false;
  /** @type {string | null} */
  let failure = null;
  let usage = { input: 0, output: 0, cacheRead: 0 };

  emit({ type: 'status', text: 'Reading your project' });

  for (let step = 0; step < MAX_TOOL_TURNS; step++) {
    const lastStep = step === MAX_TOOL_TURNS - 1;
    /** @type {Anthropic.Beta.BetaMessage | null} */
    let message = null;
    let streamedText = '';
    while (!message) {
      const target = targets[targetIndex];
      /** @type {Anthropic.Beta.MessageCreateParamsStreaming} */
      const params = {
        model,
        max_tokens: MAX_OUTPUT_TOKENS,
        system: [{ type: 'text', text: DIRECTOR_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
        messages: apiMessages,
        tools: toolsFor(target.direct),
        tool_choice: lastStep ? { type: 'none' } : { type: 'auto' },
        output_config: { effort },
        stream: true,
        ...(target.direct
          ? {
            thinking: { type: 'adaptive', display: 'updates' },
            betas: ['server-side-fallback-2026-07-01', 'thinking-display-updates-2026-08-18'],
            fallbacks: 'default',
          }
          : {}),
      };
      try {
        const stream = target.client.beta.messages.stream(params, { signal });
        stream.on('text', (delta) => { streamedText += delta; emit({ type: 'text', delta }); });
        stream.on('thinking', (delta) => { if (delta) emit({ type: 'thinking', delta }); });
        message = await stream.finalMessage();
      } catch (err) {
        if (isAbort(err) || signal?.aborted) { stopped = true; finalReply += streamedText; break; }
        /* nothing streamed yet: the next way to Claude may work (a bad key, an outage) */
        if (!streamedText && targetIndex < targets.length - 1) {
          targetIndex += 1;
          emit({ type: 'status', text: 'Retrying on the backup AI route' });
          continue;
        }
        failure = errorText(err);
        finalReply += streamedText;
        break;
      }
    }
    if (!message) break;

    usage = {
      input: usage.input + (message.usage?.input_tokens ?? 0),
      output: usage.output + (message.usage?.output_tokens ?? 0),
      cacheRead: usage.cacheRead + (message.usage?.cache_read_input_tokens ?? 0),
    };
    const text = message.content.filter((b) => b.type === 'text').map((b) => /** @type {Anthropic.Beta.BetaTextBlock} */ (b).text).join('');
    if (text.trim()) finalReply += (finalReply && !finalReply.endsWith('\n') ? '\n\n' : '') + text;

    if (message.stop_reason === 'refusal') {
      finalReply += '\n\nThe AI declined this request. Try rephrasing it.';
      break;
    }
    const toolUses = /** @type {Anthropic.Beta.BetaToolUseBlock[]} */ (message.content.filter((b) => b.type === 'tool_use'));
    if (toolUses.length === 0 || message.stop_reason === 'end_turn') {
      if (message.stop_reason === 'max_tokens') finalReply += '\n\n_The reply hit its length limit._';
      if (toolUses.length === 0) break;
    }

    apiMessages.push({ role: 'assistant', content: message.content });
    /** @type {Anthropic.Beta.BetaToolResultBlockParam[]} */
    const results = [];
    for (const call of toolUses) {
      const input = /** @type {Record<string, any>} */ (call.input);
      const path = typeof input?.path === 'string' ? input.path : typeof input?.page === 'string' ? input.page : undefined;
      emit({ type: 'tool', id: call.id, name: call.name, path, status: 'start' });
      /* the last call of a reply cut off at max_tokens has incomplete input */
      const truncated = message.stop_reason === 'max_tokens' && call === toolUses[toolUses.length - 1];
      const problem = truncated
        ? 'This call was cut off because the reply hit its length limit. Send a smaller change (edit_project_file), or split the file.'
        : invalidInput(call.name, input);
      if (problem) {
        results.push({ type: 'tool_result', tool_use_id: call.id, is_error: true, content: problem });
        emit({ type: 'tool', id: call.id, name: call.name, path, status: 'error', summary: problem });
        activity.push({ name: call.name, path, ok: false, summary: problem });
        continue;
      }
      try {
        const out = await runTool(project.path, call.name, input, turn);
        results.push({ type: 'tool_result', tool_use_id: call.id, content: out.content });
        emit({ type: 'tool', id: call.id, name: call.name, path: out.path ?? path, status: 'done', summary: out.summary });
        activity.push({ name: call.name, path: out.path ?? path, ok: true, summary: out.summary });
        if (['write_project_file', 'edit_project_file', 'delete_project_file'].includes(call.name) && out.path) {
          onFilesChanged?.([out.path]);
          emit({ type: 'files', files: [...turn.changed] });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        results.push({ type: 'tool_result', tool_use_id: call.id, is_error: true, content: msg });
        emit({ type: 'tool', id: call.id, name: call.name, path, status: 'error', summary: msg });
        activity.push({ name: call.name, path, ok: false, summary: msg });
      }
      if (signal?.aborted) { stopped = true; break; }
    }
    if (stopped) break;
    apiMessages.push({ role: 'user', content: results });
  }

  const changedFiles = [...turn.changed];
  finalReply = finalReply.trim();
  if (stopped) finalReply = `${finalReply}${finalReply ? '\n\n' : ''}_Stopped._`;
  if (failure) finalReply = `${finalReply}${finalReply ? '\n\n' : ''}**The AI request failed:** ${failure}`;
  if (!finalReply) {
    finalReply = changedFiles.length ? `Changed ${changedFiles.map((f) => `\`${f}\``).join(', ')}.` : 'Done. Nothing needed changing.';
  }

  const turnId = `t_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  if (Object.keys(turn.snapshot).length) {
    mkdirSync(join(project.path, CHAT_DIR, UNDO_DIR), { recursive: true });
    writeFileSync(undoFile(project.path, turnId), JSON.stringify(turn.snapshot));
  }

  const now = new Date().toISOString();
  const nextHistory = [
    ...history,
    { id: `u_${turnId}`, role: 'user', content: cleanPrompt, createdAt: now },
    {
      id: `a_${turnId}`,
      role: 'assistant',
      content: finalReply,
      changedFiles,
      activity,
      turnId,
      undoable: Object.keys(turn.snapshot).length > 0,
      error: Boolean(failure),
      stopped,
      createdAt: new Date().toISOString(),
    },
  ];
  saveChatHistory(project.path, nextHistory);

  if (failure && !changedFiles.length && !stopped) {
    /* nothing happened: still saved so the person sees why, but the caller should not charge for it */
  }

  return {
    messages: nextHistory,
    reply: finalReply,
    changedFiles,
    provider: targets[targetIndex]?.name ?? '',
    model,
    usage,
    failed: Boolean(failure),
    stopped,
  };
}
