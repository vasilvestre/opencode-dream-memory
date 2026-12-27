// The dream binary against a fake opencode: what leaves the machine, what a bad answer may do to
// the notes, and when the job must stay off. All fail silently in production, hence this check.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Not under /tmp: a wildcard in dream-projects skips it on purpose.
const T = fs.mkdtempSync(path.join(REPO, '.check-dream-'));
const START = Date.now();

const put = (file, text) => {
  fs.mkdirSync(path.dirname(path.join(T, file)), { recursive: true });
  fs.writeFileSync(path.join(T, file), text);
};
const get = (file) => (fs.existsSync(path.join(T, file)) ? fs.readFileSync(path.join(T, file), 'utf8') : '');
const repo = (dir) => {
  execFileSync('git', ['init', '-q', path.join(T, dir)]);
  return path.join(T, dir);
};

const sessions = [];
const session = (directory, text, at = Date.now(), info = {}) => {
  const id = `ses${sessions.length}`;
  sessions.unshift({ id, title: 't', location: { directory }, time: { updated: at }, ...info });
  put(`${id}.json`, JSON.stringify({ messages: [
    { type: 'user', text, time: { created: at } },
    { type: 'assistant', content: [{ type: 'text', text: 'done' }], time: { created: at } },
  ] }));
  put('sessions.json', JSON.stringify({ data: sessions, cursor: {} }));
  while (Date.now() <= at); // the next run must start after this session
};

const run = (args = [], { answer = '', flags = '-home_memory', input = '', cwd = T } = {}) => {
  put('answer', answer);
  put('sent', '');
  return spawnSync(path.join(REPO, 'dream/dream'), args, {
    encoding: 'utf8', input, cwd,
    env: { ...process.env, HOME: `${T}/home`, XDG_CONFIG_HOME: `${T}/xdg`, FAKE: T, PATH: `${T}/bin:${process.env.PATH}`,
      OPENCODE_FLAGS: flags, DREAM_SINCE_HOURS: '', DREAM_HOME: `${T}/dreams`, DREAM_PROJECTS: `${T}/list`, DREAM_MODELS: `${T}/models` },
  });
};
const reply = (lines, extra = '') => ({ answer: `=== SUMMARY\n${lines.join('\n')}\n${extra}=== END\n` });

try {
  put('bin/opencode', `#!/usr/bin/env node
import fs from 'node:fs';
import { execSync } from 'node:child_process';
const T = process.env.FAKE, a = process.argv.slice(2);
if (a[0] === 'api') console.log(fs.readFileSync(T + '/sessions.json', 'utf8'));
else if (a[1] === 'export') console.log(fs.readFileSync(T + '/' + a[2] + '.json', 'utf8'));
else {
  if (fs.existsSync(T + '/during')) execSync(fs.readFileSync(T + '/during', 'utf8'));
  if (a.at(-1).startsWith('Tidy one page')) { console.log(fs.readFileSync(T + '/tidy', 'utf8')); process.exit(); }
  fs.appendFileSync(T + '/sent', a.join(' ') + '\\n'); console.log(fs.readFileSync(T + '/answer', 'utf8')); }
`);
  fs.chmodSync(`${T}/bin/opencode`, 0o755);
  put('models', '# comment\nlight fake/model\n');
  put('list', `*   # everything\n!${T}/clients/*\n`);
  repo('dreams');
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@t']]) execFileSync('git', ['-C', `${T}/dreams`, 'config', k, v]);

  const app = repo('perso/app');
  const client = repo('clients/shop');
  const twin = repo('oss/app');
  const old = [1, 2, 3, 4, 5, 6].map((i) => `- 2026-01-0${i}: fact ${i}`);
  const memory = 'dreams/projects/app/MEMORY.md';
  put(memory, `# app\n\n## Facts\n${old.join('\n')}\n- 2026-01-07: old <think> note\n`);
  put('dreams/MEMORY.md', '# Shared\n');
  session(app, 'use API_KEY=abc123 and <think>x</think> and ghp_0123456789abcdef');
  session(client, 'CLIENTWORD');
  session(app, 'OWNOUTPUT', undefined, { agent: 'dream-notes' });
  session(app, 'BUILTIN', undefined, { metadata: { homeMemoryMaintenance: true } });
  session(app, 'CHILDWORD', undefined, { parentID: 'ses0' });

  // Off under home_memory, from the environment or a config file; the read-only verbs still work.
  put('xdg/opencode/opencode.jsonc', '{ // on\n "experimental": { "home_memory": true, }, }');
  for (const [args, flags] of [[[], 'home_memory'], [['corpus'], 'all'], [[], '']]) {
    const r = run(args, { flags });
    assert.equal(r.status, 0);
    assert.match(r.stderr, /disabled while experimental\.home_memory/);
    assert.ok(!get('sent') && !fs.existsSync(`${T}/dreams/.dreams`), 'dream worked while disabled');
  }
  assert.match(run(['status'], { flags: 'home_memory' }).stdout, /^root: /);

  // Corpus mode sends and writes nothing.
  let r = run(['corpus']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /API_KEY=\[redacted\]/);
  assert.ok(!get('sent') && !fs.existsSync(`${T}/dreams/.dreams`));

  // Discover prints only what the list leaves out.
  assert.equal(run(['discover']).stdout, `${client}\n`);

  // A torn answer, a mangled summary, a mass deletion: nothing written, read again.
  const before = get(memory);
  let cursor;
  for (const bad of [`=== SUMMARY\n${old.join('\n')}`, reply([...old, 'tail of a page glued here']).answer,
    reply(old.slice(0, 1)).answer, reply(old, '=== PAGE MEMORY\nstolen\n').answer, '']) {
    r = run([], { answer: bad });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /nothing written/);
    assert.equal(get(memory), before);
    cursor ??= get('dreams/.dreams/last-run/app');
    assert.ok(Number(cursor) < START - 3_600_000 && get('dreams/.dreams/last-run/app') === cursor, 'the cursor moved');
  }
  const sent = get('sent');
  for (const part of ['fact 1', '--archived', 'fake/model']) assert.ok(sent.includes(part), `${part} was not sent`);
  for (const leak of ['abc123', 'ghp_0123', '<think>', 'CLIENTWORD', 'OWNOUTPUT', 'BUILTIN', 'CHILDWORD']) assert.ok(!sent.includes(leak), `${leak} was sent`);
  assert.equal(sent.split('Your previous answer was refused').length, 2, 'the second try must say what was wrong');
  assert.ok(!get('dreams/.dreams/scanned'), 'a failed run counts as read');

  // A good answer: the retired line moves, the page appears, the preference waits.
  r = run([], reply([...old.slice(1), '- 2026-02-01: new fact'], '=== PAGE Deploy Steps.md\nrun make\n=== USER\n- likes tea\n'));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(get(memory).includes('new fact') && !get(memory).includes('fact 1'));
  assert.ok(get('dreams/projects/app/archive.md').includes('fact 1'));
  assert.ok(get('dreams/projects/app/deploy-steps.md').includes('run make'));
  assert.ok(get('dreams/PROPOSED.md').includes('likes tea') && !get('dreams/MEMORY.md').includes('likes tea'));
  const tracked = execFileSync('git', ['-C', `${T}/dreams`, 'ls-files'], { encoding: 'utf8' });
  assert.ok(tracked.includes('deploy-steps.md') && !tracked.includes('.dreams'), tracked);

  // Already read: no second call.
  run([], reply(['- x']));
  assert.ok(!get('sent'), 'a session was read twice');

  // Another folder with the same name gets its own notes.
  session(twin, 'twin');
  r = run([], reply(['- 2026-02-02: twin fact']));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(get('dreams/projects/app-2/MEMORY.md').includes('twin fact') && !get(memory).includes('twin fact'));
  assert.deepEqual(JSON.parse(get('dreams/projects.json')), { app, 'app-2': twin });

  // A moved folder keeps its notes. Another repository, or a copy next to the original, does not.
  const moving = repo('perso/shop');
  const from = (dir, projectID) => { session(dir, 'hi', undefined, { projectID }); return run([], reply(['- 2026-02-02: shop fact'])); };
  assert.equal(from(moving, 'r1').status, 0);
  assert.equal(from(repo('copy/shop'), 'r1').status, 0);
  fs.mkdirSync(`${T}/new`);
  fs.renameSync(moving, `${T}/new/shop`);
  assert.equal(from(repo('other/shop'), 'r2').status, 0);
  assert.equal(from(`${T}/new/shop`, 'r1').status, 0);
  const { shop, 'shop-2': copy, 'shop-3': other, ...rest } = JSON.parse(get('dreams/projects.json'));
  assert.deepEqual([shop, copy, other], [`${T}/new/shop`, `${T}/copy/shop`, `${T}/other/shop`]);
  assert.ok(!('shop-4' in rest), 'an old session brought the old place back');
  // Moved inside a folder that took its old name.
  const nested = repo('perso/nest');
  assert.equal(from(nested, 'r4').status, 0);
  fs.renameSync(nested, `${T}/new/nest`);
  fs.mkdirSync(nested);
  fs.renameSync(`${T}/new/nest`, `${nested}/nest`);
  assert.equal(from(`${nested}/nest`, 'r4').status, 0);
  const nests = Object.entries(JSON.parse(get('dreams/projects.json'))).filter(([n]) => n.startsWith('nest'));
  assert.deepEqual(nests, [['nest', `${nested}/nest`]]);
  // Moved before dream ever saw it: the old sessions join the new place at once.
  const late = repo('perso/late');
  session(late, 'before', undefined, { projectID: 'r3' });
  fs.renameSync(late, `${T}/new/late`);
  assert.equal(from(`${T}/new/late`, 'r3').status, 0);
  assert.ok(get('sent').includes('before'));
  assert.deepEqual(Object.keys(JSON.parse(get('dreams/projects.json'))).filter((n) => n.startsWith('late')), ['late']);

  // Too long: the last lines move to the archive, none disappears.
  const long = Array.from({ length: 30 }, (_, i) => `- 2026-02-03: ${i} ${'é'.repeat(90)}`);
  session(twin, 'more');
  assert.equal(run([], reply(['- 2026-02-02: twin fact', ...long])).status, 0);
  const [kept, archive] = [get('dreams/projects/app-2/MEMORY.md'), get('dreams/projects/app-2/archive.md')];
  assert.ok(kept.length < 3000 && long.every((l) => kept.includes(l) !== archive.includes(l)));

  // A file written by hand holds more than a list: it stays whole in a page.
  const hand = repo('perso/hand');
  put('dreams/projects/hand/MEMORY.md', '# hand\n\n## My own title\nprose\n- 2026-01-01: fact\n');
  session(hand, 'hi');
  assert.equal(run([], reply(['- 2026-01-01: fact'])).status, 0);
  assert.ok(get('dreams/projects/hand/memory-before-pages.md').includes('My own title\nprose'));

  // `dream note` writes at once, in the notes of this project only.
  const shared = get('dreams/MEMORY.md');
  const twinNotes = get('dreams/projects/app-2/MEMORY.md');
  r = run(['note', 'the port is 8123,', 'password=hunter2'], { cwd: app });
  assert.equal(r.status, 0, r.stderr);
  assert.match(get(memory), /^# app\n\n- \d{4}-\d\d-\d\d: the port is 8123, password=\[redacted\]\n/);
  assert.equal(get('dreams/projects/app-2/MEMORY.md'), twinNotes, 'a note reached the project next door');
  assert.ok(!get('sent'), 'a note called the model');
  assert.equal(run(['note', '--everywhere', 'likes coffee'], { cwd: app }).status, 0);
  assert.ok(get('dreams/PROPOSED.md').includes('- likes coffee') && get('dreams/MEMORY.md') === shared);
  for (const [args, cwd, flags] of [[[], app], [['x'.repeat(501)], app], [['CLIENTNOTE'], client], [['off'], app, 'home_memory']]) {
    r = run(['note', ...args], { cwd, flags });
    assert.equal(r.status, 1, r.stderr);
  }
  assert.ok(!get('dreams/projects.json').includes('clients'), 'an excluded project got notes');
  // A full summary makes room through the archive.
  assert.equal(run(['note', 'on top'], { cwd: twin }).status, 0);
  const room = get('dreams/projects/app-2/MEMORY.md');
  assert.ok(room.includes(': on top') && room.length < 3000);
  assert.ok(long.every((l) => room.includes(l) || get('dreams/projects/app-2/archive.md').includes(l)), 'a note lost a line');
  // Noted while the model was thinking: the run must not overwrite it.
  session(app, 'slow');
  put('during', `cd ${app} && ${path.join(REPO, 'dream/dream')} note landed during the run`);
  assert.equal(run([], reply(get(memory).split('\n').filter((l) => l.startsWith('- ')))).status, 0);
  fs.rmSync(`${T}/during`);
  assert.ok(get(memory).includes('landed during the run'), 'the run overwrote a note');

  // A page that outgrew the prompt is rewritten once, and the text before is kept.
  const page = 'dreams/projects/app/deploy-steps.md';
  const big = `# deploy-steps\n${'run make again\n'.repeat(1600)}`;
  const same = get(memory).split('\n').filter((l) => l.startsWith('- '));
  const tidyWith = (text) => { put('tidy', text); session(app, 'more'); const out = run([], reply(same)); assert.equal(out.status, 0, out.stderr); };
  put(page, big);
  tidyWith('=== PAGE deploy-steps\ntoo short\n=== END');
  assert.equal(get(page), big, 'a page lost its text');
  tidyWith(`=== PAGE deploy-steps\n${'run make\n'.repeat(900)}=== END`);
  assert.equal(get(page), big, 'a refused page was paid for twice');
  put(page, big + 'x\n'.repeat(3000));
  tidyWith(`=== PAGE deploy-steps\n${'run make\n'.repeat(900)}=== END`);
  assert.ok(get(page).length < 9000 && get(page).startsWith('# deploy-steps\n'));
  const kept2 = fs.readdirSync(`${T}/dreams/.dreams/before-tidy/app`);
  assert.equal(get(`dreams/.dreams/before-tidy/app/${kept2[0]}`), big + 'x\n'.repeat(3000));

  // Reset asks first.
  assert.equal(run(['reset'], { input: 'n\n' }).status, 1);
  assert.ok(get(memory));
  assert.equal(run(['reset', '--yes']).status, 0);
  assert.ok(!get(memory) && get('dreams/MEMORY.md'));

  assert.equal(run(['nope']).status, 2);
  fs.rmSync(`${T}/list`);
  assert.equal(run().status, 1, 'a missing project list must stop the run');
  console.log('ok: dream sends no client and no secret, a bad answer changes nothing, home_memory turns it off');
} finally {
  fs.rmSync(T, { recursive: true, force: true });
}
