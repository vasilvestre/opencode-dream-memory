// Smoke test: shared and per-project memory are injected separately, a missing
// file contributes nothing, each part is clipped on its own, and the
// experimental.home_memory guard, subagent skip and skipAgents options hold.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-memory-'));
const configHome = path.join(home, 'config');
fs.mkdirSync(configHome, { recursive: true });
process.env.DREAM_HOME = home;
// Isolate from the host OpenCode config: the host may enable
// experimental.home_memory, which would turn the plugin off in every test.
process.env.XDG_CONFIG_HOME = configHome;
process.env.OPENCODE_FLAGS = '';

const { default: plugin, homeMemoryEnabled } = await import('../.opencode/plugins/dream-memory.js');

assert.equal(plugin.id, 'vasilvestre.opencode-dream-memory');

// The plugin only reads the base name of the project directory. It registers
// one handler per hook, so the harness keeps them by name.
async function inject(directory, hook = 'context', { options, get, event: fields } = {}) {
  const handlers = {};
  const session = {
    hook: async (name, fn) => {
      handlers[name] = fn;
    },
  };
  if (get) session.get = get;
  await plugin.setup({
    location: { directory, project: { canonical: directory } },
    options,
    session,
  });
  assert.deepEqual(Object.keys(handlers).sort(), ['compaction', 'context'], 'setup registers one context hook and one compaction hook');
  const event = { system: [], ...fields };
  await handlers[hook](event);
  return event.system;
}

const root = path.join(home, 'MEMORY.md');
const project = (name) => {
  const dir = path.join(home, 'projects', name);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'MEMORY.md');
};

assert.equal((await inject('/work/a')).length, 0, 'missing files inject nothing');

fs.writeFileSync(root, '# Shared\n\n## Global\n- rules live in instructions files\n');
let blocks = await inject('/work/a');
assert.equal(blocks.length, 1, 'shared memory alone injects one block');
assert.match(blocks[0].text, /instructions files/);
assert.ok(!blocks[0].text.includes('Project memory'), 'no project section without a file');
assert.ok(!blocks[0].text.includes('# Shared'), 'the top-level title is dropped');

fs.writeFileSync(project('a'), '# a\n\n- project a fact\n');
fs.writeFileSync(project('b'), '# b\n\n- project b fact\n');

blocks = await inject('/work/a');
assert.equal(blocks.length, 1);
assert.match(blocks[0].text, /instructions files[\s\S]*Project memory \(a\):\n- project a fact/, 'shared memory comes first, then the current project');
assert.ok(!blocks[0].text.includes('project b fact'), "another project's memory stays out");
assert.ok(!blocks[0].text.includes('# a'), 'the project title is dropped');

blocks = await inject('/work/b');
assert.match(blocks[0].text, /project b fact/, 'the block follows the project');
assert.ok(!blocks[0].text.includes('project a fact'));

fs.writeFileSync(project('a'), `# a\n\n${'x'.repeat(4000)}\n- tail fact\n`);
blocks = await inject('/work/a');
assert.match(blocks[0].text, /\[a memory truncated: \d+ characters dropped/, 'an oversized project file is truncated');
assert.ok(!blocks[0].text.includes('tail fact'), 'the tail is what gets dropped');
assert.ok(blocks[0].text.length < 200 + 1000 + 3000 + 300, 'the whole block stays bounded');

// Detail pages are named, never injected.
fs.writeFileSync(project('a'), '# a\n\n- project a fact\n');
fs.writeFileSync(path.join(home, 'projects', 'a', 'deploy.md'), 'page body\n');
blocks = await inject('/work/a');
assert.match(blocks[0].text, /projects\/a\/, read the page you need.*: deploy\.md/, 'the block names the pages');
assert.ok(!blocks[0].text.includes('page body'), 'a page is not injected');

// projects.json tells apart two folders with the same name.
fs.mkdirSync(path.join(home, 'projects', 'a-2'));
fs.writeFileSync(path.join(home, 'projects', 'a-2', 'MEMORY.md'), '- twin fact\n');
fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify({ a: '/work/a', 'a-2': '/oss/a' }));
assert.match((await inject('/work/a'))[0].text, /project a fact/);
blocks = await inject('/oss/a');
assert.match(blocks[0].text, /twin fact/);
assert.ok(!blocks[0].text.includes('project a fact'), 'a twin folder does not read its neighbour');
assert.ok(!(await inject('/other/a'))[0].text.includes('project a fact'), 'an unknown twin reads nothing');
fs.writeFileSync(path.join(home, 'projects.json'), '{broken');
assert.match((await inject('/work/a'))[0].text, /project a fact/, 'a broken map falls back to the base name');
fs.rmSync(path.join(home, 'projects.json'));

// Compaction gets the same memory as the agent loop, with the same budget.
fs.writeFileSync(project('a'), '# a\n\n- project a fact\n');
const context = await inject('/work/a', 'context');
const compaction = await inject('/work/a', 'compaction');
assert.deepEqual(compaction, context, 'the compaction hook injects the same block as the context hook');
assert.match(compaction[0].text, /project a fact/);

// The summary is the model's job. The hook only adds context.
const event = { system: [], result: undefined };
const handlers = {};
await plugin.setup({
  location: { directory: '/work/a', project: { canonical: '/work/a' } },
  session: { hook: async (name, fn) => (handlers[name] = fn) },
});
await handlers.compaction(event);
assert.equal(event.result, undefined, 'the compaction hook never replaces the summary');

// experimental.home_memory disables injection. OPENCODE_FLAGS wins over the
// config documents.
process.env.OPENCODE_FLAGS = 'home_memory';
assert.equal(homeMemoryEnabled('/work/a'), true, 'OPENCODE_FLAGS=home_memory enables the flag');
assert.deepEqual(await inject('/work/a', 'context'), [], 'the context hook injects nothing under home_memory');
assert.deepEqual(await inject('/work/a', 'compaction'), [], 'the compaction hook injects nothing under home_memory');
process.env.OPENCODE_FLAGS = '-home_memory';
assert.equal(homeMemoryEnabled('/work/a'), false, 'OPENCODE_FLAGS=-home_memory disables the flag');
assert.equal((await inject('/work/a')).length, 1, 'toggling the flag back re-enables injection');
process.env.OPENCODE_FLAGS = 'all';
assert.equal(homeMemoryEnabled('/work/a'), true, 'OPENCODE_FLAGS=all enables home_memory');
process.env.OPENCODE_FLAGS = '-home_memory,all';
assert.equal(homeMemoryEnabled('/work/a'), false, 'an explicit -home_memory beats all');
process.env.OPENCODE_FLAGS = '';

// Config documents: explicit home_memory, all_flags, JSONC syntax, and project
// config overriding global.
const writeConfig = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const globalConfig = path.join(configHome, 'opencode', 'opencode.jsonc');

writeConfig(globalConfig, '{ // comment\n  "experimental": { "home_memory": true, },\n}\n');
assert.equal(homeMemoryEnabled('/work/a'), true, 'a global JSONC config enables home_memory');
writeConfig(globalConfig, '{\n  "experimental": { "home_memory": false }\n}\n');
assert.equal(homeMemoryEnabled('/work/a'), false, 'a global config can disable home_memory');
assert.equal((await inject('/work/a')).length, 1, 'a config toggle back re-enables injection');
writeConfig(globalConfig, '{\n  "experimental": { "all_flags": true }\n}\n');
assert.equal(homeMemoryEnabled('/work/a'), true, 'experimental.all_flags enables home_memory');

writeConfig(globalConfig, '{\n  "experimental": { "home_memory": false }\n}\n');
const override = path.join(home, 'work', 'override');
writeConfig(path.join(override, 'opencode.json'), '{"experimental":{"home_memory":true}}');
assert.equal(homeMemoryEnabled(override), true, 'a project config overrides the global config');
assert.equal(homeMemoryEnabled('/work/a'), false, 'the global config still applies elsewhere');

const deep = path.join(home, 'work', 'deep');
writeConfig(
  path.join(deep, '.opencode', 'opencode.jsonc'),
  '{ /* block */\n  "experimental": {\n    "home_memory": true, // on\n  },\n}\n',
);
assert.equal(homeMemoryEnabled(deep), true, '.opencode/opencode.jsonc parses comments and trailing commas');

fs.rmSync(path.join(configHome, 'opencode'), { recursive: true, force: true });
assert.equal(homeMemoryEnabled('/work/a'), false, 'with no config the flag defaults off');

// Child and subagent sessions skip by default.
const child = await inject('/work/a', 'context', {
  get: async () => ({ parentID: 'parent' }),
  event: { sessionID: 'child-1' },
});
assert.deepEqual(child, [], 'a child session (parentID without fork) is skipped');

const metadataChild = await inject('/work/a', 'context', {
  get: async () => ({ metadata: { parentSessionID: 'parent' } }),
  event: { sessionID: 'child-2' },
});
assert.deepEqual(metadataChild, [], 'a session whose metadata names a parent session is skipped');

const forked = await inject('/work/a', 'context', {
  get: async () => ({ parentID: 'parent', fork: true }),
  event: { sessionID: 'fork-1' },
});
assert.equal(forked.length, 1, 'a forked session is not treated as a child');

const topLevel = await inject('/work/a', 'context', {
  get: async () => ({ parentID: undefined }),
  event: { sessionID: 'top-1' },
});
assert.equal(topLevel.length, 1, 'a top-level session receives memory');

const wrapped = await inject('/work/a', 'context', {
  get: async () => ({ data: { parentID: 'parent' } }),
  event: { sessionID: 'child-3' },
});
assert.deepEqual(wrapped, [], 'a session lookup wrapped in data is inspected');

const noLookup = await inject('/work/a', 'context', { event: { sessionID: 'no-get' } });
assert.equal(noLookup.length, 1, 'a missing session.get fails open and injects');

const throwing = await inject('/work/a', 'context', {
  get: async () => {
    throw new Error('lookup failed');
  },
  event: { sessionID: 'throws' },
});
assert.equal(throwing.length, 1, 'a failing session.get fails open and injects');

const childrenAllowed = await inject('/work/a', 'context', {
  options: { skipSubagents: false },
  get: async () => ({ parentID: 'parent' }),
  event: { sessionID: 'child-4' },
});
assert.equal(childrenAllowed.length, 1, 'skipSubagents: false injects into a child session');

// The session lookup is cached per session: one request pays one call.
let lookups = 0;
const cachedHandlers = {};
await plugin.setup({
  location: { directory: '/work/a', project: { canonical: '/work/a' } },
  session: {
    hook: async (name, fn) => (cachedHandlers[name] = fn),
    get: async () => {
      lookups += 1;
      return { parentID: 'parent' };
    },
  },
});
const first = { system: [], sessionID: 'cached-child' };
const second = { system: [], sessionID: 'cached-child' };
await cachedHandlers.context(first);
await cachedHandlers.context(second);
assert.equal(lookups, 1, 'the subagent lookup is cached per session');
assert.deepEqual(first.system, [], 'the cached child session stays skipped');

// A session keeps the block it started with, so its prompt cache survives a dream
// run. A compaction rewrites the context anyway: the next request reads anew.
fs.writeFileSync(project('a'), '# a\n\n- first fact\n');
const frozenHandlers = {};
await plugin.setup({
  location: { directory: '/work/a', project: { canonical: '/work/a' } },
  session: { hook: async (name, fn) => (frozenHandlers[name] = fn), get: async () => ({}) },
});
const ask = async (hook, sessionID) => {
  const request = { system: [], sessionID };
  await frozenHandlers[hook](request);
  return request.system[0].text;
};
const started = await ask('context', 'long');
fs.writeFileSync(project('a'), '# a\n\n- second fact\n');
assert.equal(await ask('context', 'long'), started, 'a running session keeps its block');
assert.match(await ask('context', 'new'), /second fact/, 'a new session reads the current notes');
assert.equal(await ask('compaction', 'long'), started, 'the compaction request keeps its cache too');
assert.match(await ask('context', 'long'), /second fact/, 'after a compaction the notes are read again');
fs.writeFileSync(project('a'), '# a\n\n- project a fact\n');

// The dream job's own agents skip by default and the list can be overridden.
assert.deepEqual(
  await inject('/work/a', 'context', { event: { agent: 'dream-notes' } }),
  [],
  'the dream-notes agent is skipped by default',
);
assert.equal((await inject('/work/a', 'context', { event: { agent: 'build' } })).length, 1, 'other agents still receive memory');
assert.equal(
  (
    await inject('/work/a', 'context', {
      options: { skipAgents: [] },
      event: { agent: 'dream-notes' },
    })
  ).length,
  1,
  'skipAgents: [] clears the default skip list',
);
assert.deepEqual(
  await inject('/work/a', 'context', {
    options: { skipAgents: 'custom-agent' },
    event: { agent: 'custom-agent' },
  }),
  [],
  'skipAgents accepts a single agent name',
);

// The metrics log shows each mode transition once.
const logFile = path.join(home, 'metrics.jsonl');
process.env.OPENCODE_FLAGS = 'home_memory';
const logHandlers = {};
await plugin.setup({
  location: { directory: '/work/a', project: { canonical: '/work/a' } },
  options: { log: logFile },
  session: { hook: async (name, fn) => (logHandlers[name] = fn) },
});
await logHandlers.context({ system: [] });
await logHandlers.context({ system: [] });
process.env.OPENCODE_FLAGS = '';
const reenabled = { system: [] };
await logHandlers.context(reenabled);
assert.equal(reenabled.system.length, 1, 'a flag toggle back re-enables injection on the next request');
process.env.OPENCODE_FLAGS = 'home_memory';
await logHandlers.context({ system: [] });
process.env.OPENCODE_FLAGS = '';
const lines = fs
  .readFileSync(logFile, 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line));
assert.deepEqual(
  lines.map((line) => line.event),
  ['disabled', 'enabled', 'inject', 'disabled'],
  'the log records each transition once',
);
assert.equal(lines[0].reason, 'experimental.home_memory');

// A missing memory file still adds nothing, and a broken one does not throw.
fs.rmSync(root);
fs.rmSync(path.join(home, 'projects'), { recursive: true, force: true });
assert.deepEqual(await inject('/work/a', 'compaction'), [], 'missing files inject nothing into compaction');
const broken = project('a');
fs.rmSync(broken, { force: true });
fs.mkdirSync(broken);
assert.deepEqual(await inject('/work/a', 'compaction'), [], 'an unreadable file injects nothing and does not throw');

// /dream: the state it shows comes from this package, so the command ships here.
const commands = {};
const prompts = [];
await plugin.setup({
  location: { directory: '/work/a', project: { canonical: '/work/a' } },
  options: {},
  session: {
    hook: async () => {},
    prompt: async (input) => prompts.push(input),
  },
  command: {
    transform: async (callback) => callback({ add: (definition) => (commands[definition.name] = definition) }),
  },
});
assert.deepEqual(Object.keys(commands), ['dream'], 'setup registers the /dream command');
assert.match(commands.dream.description, /dream job state/);
await commands.dream.execute({ sessionID: 'ses_1', prompt: { text: '' }, delivery: 'steer' });
assert.equal(prompts.length, 1, 'the command sends one prompt');
assert.equal(prompts[0].sessionID, 'ses_1');
assert.equal(prompts[0].delivery, 'steer');
assert.ok(prompts[0].text.startsWith('Here is the current state of the dream job'), 'the prompt starts with the summary request');
assert.ok(prompts[0].text.includes(`root:  ${home}`), 'the prompt embeds the status output');

// A command API that throws costs only /dream, never the memory hooks.
await plugin.setup({
  location: { directory: '/work/a', project: { canonical: '/work/a' } },
  options: {},
  session: { hook: async () => {} },
  command: { transform: async () => { throw new Error('no command API'); } },
});

fs.rmSync(home, { recursive: true, force: true });
console.log('ok: plugin checks');
