// dream-memory — OpenCode plugin (v2).
//
// Injects shared memory plus the memory of the current project into the system
// prompt on every agent-loop LLM request, so it survives context compaction.
// AGENTS.md does not: it is summarized away when a session gets long.
//
// Files are read once per session and again after a compaction, so a rewrite never
// changes a running session. A missing or unreadable file contributes nothing: this hook
// runs on every request, and throwing here would break all of them.
//
// When OpenCode enables experimental.home_memory, the built-in memory workspace
// replaces this plugin and the nightly job. The flag is resolved on each request
// from OPENCODE_FLAGS and the config documents OpenCode reads for this location,
// so toggling it needs no restart.
//
// Child and subagent sessions are skipped by default: they return tool notes,
// review findings or search results, not user-facing prose, so a memory copy is
// wasted tokens. The dream job's own agents are skipped too: they write the
// memory, and reading it back would feed the pass its own output.
//
// Layout under $DREAM_HOME (default ~/dreams):
//   MEMORY.md                facts true in every project
//   projects/<name>/MEMORY.md summary of one project, injected
//   projects/<name>/*.md      detail, only listed: the agent reads them on demand
//   projects.json             <name> -> project directory, written by dream
//
// <name> is the base name of the project directory, unless projects.json gives
// that name to another directory: two folders called the same share nothing.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeLogger } from '@vasilvestre/opencode-plugin-kit';

const HOME = process.env.DREAM_HOME || path.join(os.homedir(), 'dreams');

// The status script ships in this package under dream/. install.sh also copies
// it to PATH, which is the only copy left when the plugin file itself was
// copied into ~/.config/opencode/plugins instead of loaded from the package.
// The binary built next to this file in a clone, else the installed one.
const DREAM_BIN = fileURLToPath(new URL('../../dream/dream', import.meta.url));
const DREAM_PROMPT =
  'Here is the current state of the dream job. Summarize it in three lines, and\n' +
  'name the one thing that looks wrong or missing. Do not run anything.';

// Cut points, not writer budgets: dream stays below them. Shared memory is injected into every session,
// so its share is the smaller one.
const ROOT_MAX = 1000;
const PROJECT_MAX = 3000;
const PAGES_LISTED = 25;

// The npm package ships the plugin alone: never name a command that is not there.
function hasDream() {
  const dirs = [path.join(os.homedir(), '.local/bin'), ...(process.env.PATH ?? '').split(path.delimiter)];
  return dirs.some((dir) => dir && fs.existsSync(path.join(dir, 'dream')));
}

const HEADER =
  'Cross-session memory, written by a nightly pass from earlier sessions and possibly stale. ' +
  'Trust the repository and the live system over this block.' +
  (hasDream()
    ? ' When the user asks you to remember something, run `dream note "one fact, in English"` from the project; ' +
      'add --everywhere for a preference that holds in every project.'
    : '');

const CONFIG_NAMES = ['opencode.jsonc', 'opencode.json'];

// The dream job's own agents. Injecting the memory they are writing would feed
// the pass its own output, so they skip by default. `skipAgents: []` clears it.
const DEFAULT_SKIP_AGENTS = ['dream-notes'];

// Drop comments and trailing commas so JSONC parses as JSON. Strings are left
// alone: a // inside a URL is not a comment.
function stripJsonc(text) {
  let out = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 1;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += ch;
  }

  let cleaned = '';
  let inStr = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (inStr) {
      cleaned += ch;
      if (ch === '\\') {
        cleaned += out[i + 1] ?? '';
        i += 1;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

// Lowest to highest precedence, mirroring how OpenCode merges config files:
// global, project opencode.json(c) from farthest to closest, project
// .opencode/opencode.json(c) in the same order, then the system directory.
function configFiles(directory) {
  const files = [];
  const add = (dir) => {
    for (const name of CONFIG_NAMES) files.push(path.join(dir, name));
  };

  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  add(path.join(xdg, 'opencode'));

  const chain = [];
  let current = path.resolve(directory || os.homedir());
  while (true) {
    chain.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  chain.reverse();
  for (const dir of chain) add(dir);
  for (const dir of chain) add(path.join(dir, '.opencode'));
  add('/etc/opencode');
  return files;
}

function readConfig(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(stripJsonc(text));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    // Missing or invalid files contribute nothing, like in OpenCode.
    return null;
  }
}

// Resolve experimental.home_memory the way OpenCode does for a feature flag:
// OPENCODE_FLAGS wins, otherwise the merged config, otherwise the release
// default (off). all_flags enables every non-opt-in flag, which home_memory is.
function resolveHomeMemory(directory) {
  const raw = process.env.OPENCODE_FLAGS;
  if (raw) {
    const flags = new Map();
    for (const token of raw.split(',').map((value) => value.trim()).filter(Boolean)) {
      if (token.startsWith('-')) flags.set(token.slice(1), false);
      else flags.set(token, true);
    }
    if (flags.has('home_memory')) return flags.get('home_memory');
    if (flags.get('all') === true) return true;
  }

  let explicit;
  let allFlags;
  for (const file of configFiles(directory)) {
    const experimental = readConfig(file)?.experimental;
    if (!experimental || typeof experimental !== 'object') continue;
    if (Object.prototype.hasOwnProperty.call(experimental, 'home_memory')) {
      explicit = experimental.home_memory === true;
    }
    if (Object.prototype.hasOwnProperty.call(experimental, 'all_flags')) {
      allFlags = experimental.all_flags === true;
    }
  }
  if (explicit !== undefined) return explicit;
  if (allFlags === true) return true;
  return false;
}

// The hook runs on every request, but config files change rarely. Stat each
// candidate file and reuse the last answer while the stamps and OPENCODE_FLAGS
// stay the same, so a toggle lands on the next request without a restart.
const flagCache = new Map();

function stamp(file) {
  try {
    const st = fs.statSync(file, { bigint: true });
    return `${st.mtimeNs}:${st.size}:${st.ino}`;
  } catch {
    return '-';
  }
}

export function homeMemoryEnabled(directory) {
  const xdg = process.env.XDG_CONFIG_HOME || '';
  const key = `${xdg}\0${directory ?? ''}`;
  const signature = [
    process.env.OPENCODE_FLAGS || '',
    ...configFiles(directory).map((file) => `${file}=${stamp(file)}`),
  ].join('\0');
  const hit = flagCache.get(key);
  if (hit && hit.signature === signature) return hit.value;
  const value = resolveHomeMemory(directory);
  flagCache.set(key, { signature, value });
  return value;
}

function skipAgentSet(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return new Set(list.filter((name) => typeof name === 'string' && name));
}

// A child session is either a session with a parent session ID (parentID
// without a fork) or a session whose metadata names a parent session. Cache one
// lookup per session so each request pays at most one local API call.
async function isSubagent(ctx, event, cache) {
  const sessionID = event?.sessionID;
  if (!sessionID) return false;
  if (cache.has(sessionID)) return cache.get(sessionID);
  let child = false;
  try {
    if (typeof ctx?.session?.get === 'function') {
      const session = await ctx.session.get({ sessionID });
      const info = session?.data ?? session;
      const parentID = info?.parentID;
      const fork = info?.fork;
      child = Boolean(info?.metadata?.parentSessionID || (parentID && !fork));
    }
  } catch {
    // A missing or failing lookup fails open: inject rather than drop memory.
    child = false;
  }
  cache.set(sessionID, child);
  return child;
}

// Drop the title, cut on a line boundary, and say what was dropped. A hard byte
// cut would drop a fact without telling the model.
function read(file, max, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
  const body = text
    .split('\n')
    .filter((line) => !line.startsWith('# '))
    .join('\n')
    .trim();
  if (!body) return '';
  if (body.length <= max) return body;
  const cut = body.lastIndexOf('\n', max);
  const kept = cut > 0 ? cut : max;
  return (
    `${body.slice(0, kept)}\n` +
    `[${label} truncated: ${body.length - kept} characters dropped, ` +
    `prune ${path.relative(HOME, file)} to fit]`
  );
}

function projectName(directory) {
  const name = path.basename(directory || '');
  let owners = {};
  try {
    owners = JSON.parse(fs.readFileSync(path.join(HOME, 'projects.json'), 'utf8')) ?? {};
  } catch {
    // No map yet, or a broken one: the base name alone decides.
  }
  const own = Object.keys(owners).find((key) => owners[key] === directory);
  if (own) return own;
  if (!name || name.startsWith('.') || Object.hasOwn(owners, name)) return '';
  return name;
}

// The names of the detail pages, so the agent knows they exist.
function pageList(name) {
  let files;
  try {
    files = fs.readdirSync(path.join(HOME, 'projects', name));
  } catch {
    return '';
  }
  const pages = files.filter((file) => file.endsWith('.md') && file !== 'MEMORY.md').sort();
  if (!pages.length) return '';
  const shown = pages.slice(0, PAGES_LISTED);
  const more = pages.length > shown.length ? `, and ${pages.length - shown.length} more` : '';
  return `More detail in ${path.join(HOME, 'projects', name)}/, read the page you need before searching elsewhere: ${shown.join(', ')}${more}`;
}

function memoryBlock(directory) {
  const parts = [read(path.join(HOME, 'MEMORY.md'), ROOT_MAX, 'memory')];
  let projectMemoryBody = '';
  const name = projectName(directory);
  if (name) {
    projectMemoryBody = read(path.join(HOME, 'projects', name, 'MEMORY.md'), PROJECT_MAX, `${name} memory`);
    if (projectMemoryBody) parts.push(`Project memory (${name}):\n${projectMemoryBody}`, pageList(name));
  }
  const body = parts.filter(Boolean).join('\n\n');
  return { block: body ? `${HEADER}\n\n${body}` : '', projectMemoryBody };
}

function statusOutput() {
  const file = fs.existsSync(DREAM_BIN) ? DREAM_BIN : 'dream';
  return new Promise((resolve, reject) => {
    execFile(file, ['status'], { timeout: 15000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`dream status failed: ${String(stderr || error.message).trim()}`));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

// /dream lives here, not in @vasilvestre/opencode-agents: the state it shows
// comes from this package, and that plugin ships no dependency on it.
async function registerDreamCommand(ctx) {
  if (typeof ctx?.command?.transform !== 'function') return;
  await ctx.command.transform((editor) => {
    editor.add({
      name: 'dream',
      description: 'Show the dream job state (memory, corpus, last runs)',
      async execute(input) {
        const state = await statusOutput();
        await ctx.session.prompt({
          sessionID: input?.sessionID,
          text: `${DREAM_PROMPT}\n\n${state}`,
          delivery: input?.delivery,
        });
      },
    });
  });
}

export default {
  id: 'vasilvestre.opencode-dream-memory',
  async setup(ctx) {
    const log = makeLogger('opencode-dream-memory', ctx.options ?? ctx?.options);
    const options = ctx.options ?? {};
    // OpenCode creates one plugin instance per project location, so the project
    // is known before a session exists. Worktrees share their canonical path.
    const location = ctx.location ?? {};
    // Outside a repository OpenCode reports "/" as the project: use the folder.
    const directory = [location.project?.canonical, location.project?.directory, location.directory].find(
      (dir) => dir && dir !== '/',
    );
    const skipAgents = skipAgentSet(
      options.skipAgents === undefined ? DEFAULT_SKIP_AGENTS : options.skipAgents,
    );
    const skipSubagents = options.skipSubagents !== false;
    const childCache = new Map();
    // One block per session, read once and again after a compaction. A model call
    // resends the whole conversation, so repeating the same block costs a cache
    // read; changing it mid-session would throw away the cache of everything after.
    // ponytail: never pruned, a few KB per session until the server restarts.
    const frozen = new Map();
    const state = { disabled: undefined };

    // Say once which mode won, so the metrics log shows why memory is missing.
    const note = (disabled) => {
      if (state.disabled === disabled) return;
      state.disabled = disabled;
      if (disabled) log('disabled', { reason: 'experimental.home_memory' });
      else log('enabled');
    };
    note(homeMemoryEnabled(directory));

    const register = async (name) => {
      await ctx.session.hook(name, async (event) => {
        try {
          if (homeMemoryEnabled(directory)) {
            note(true);
            return;
          }
          note(false);
          if (event?.agent && skipAgents.has(event.agent)) return;
          if (skipSubagents && (await isSubagent(ctx, event, childCache))) return;
          const session = event?.sessionID;
          const memory = frozen.get(session) ?? memoryBlock(directory);
          // The compaction request still gets the old block; the next one reads anew.
          if (name === 'compaction') frozen.delete(session);
          else if (session) frozen.set(session, memory);
          const { block, projectMemoryBody } = memory;
          // Both events carry a system array of text parts. Compaction reads the
          // same memory the agent loop does, so the summary keeps it. We append
          // and never set event.result: the model still writes the summary.
          if (block) {
            log('inject', { chars: block.length, project: Boolean(projectMemoryBody) });
            event.system.push({ type: 'text', text: block });
          }
        } catch {
          // A throwing hook breaks the request it runs on. Inject nothing.
        }
      });
    };
    await register('context');
    await register('compaction');
    // A missing or broken command API must not cost the memory hooks.
    try {
      await registerDreamCommand(ctx);
    } catch (error) {
      log('commandFailed', { message: error?.message ?? String(error) });
    }
  },
};
