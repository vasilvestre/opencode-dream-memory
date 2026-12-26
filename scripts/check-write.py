"""dream-write against a fake opencode: what leaves the machine, and what a bad
answer may do to the notes. Both fail silently in production, hence this check."""
import json, os, shutil, subprocess, sys, tempfile, time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# Not under /tmp: a wildcard in dream-projects skips it on purpose.
T = tempfile.mkdtemp(prefix='.check-write-', dir=REPO)
NOW = int(time.time() * 1000)
FAKE = '''#!/usr/bin/env python3
import json, os, sys
T = os.environ['FAKE']; a = sys.argv[1:]
if a[0] == 'api': print(open(T + '/sessions.json').read())
elif a[:2] == ['session', 'export']: print(open(f'{T}/{a[2]}.json').read())
elif a[0] == 'run':
    open(T + '/sent', 'a').write(' '.join(a) + '\\n')
    print(open(T + '/answer').read())
'''


def put(path, text):
    path = os.path.join(T, path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, 'w').write(text)


def get(path):
    try:
        return open(os.path.join(T, path)).read()
    except FileNotFoundError:
        return ''


def repo(path):
    os.makedirs(os.path.join(T, path))
    subprocess.run(['git', 'init', '-q', os.path.join(T, path)], check=True)
    return os.path.join(T, path)


SESSIONS = []


def session(directory, text, at=NOW - 60_000, **info):
    sid = f'ses{len(SESSIONS)}'
    SESSIONS.insert(0, dict({'id': sid, 'title': 't', 'location': {'directory': directory}, 'time': {'updated': at}}, **info))
    put(f'{sid}.json', json.dumps({'messages': [
        {'type': 'user', 'text': text, 'time': {'created': at}},
        {'type': 'assistant', 'content': [{'type': 'text', 'text': 'done'}], 'time': {'created': at}}]}))
    put('sessions.json', json.dumps({'data': SESSIONS, 'cursor': {}}))


def run(answer='', *args):
    put('answer', answer)
    put('sent', '')
    env = dict(os.environ, HOME=T + '/home', FAKE=T, PATH=T + '/bin:' + os.environ['PATH'], DREAM_HOME=T + '/dreams',
               DREAM_PROJECTS=T + '/list', DREAM_MODELS=T + '/models')
    return subprocess.run([sys.executable, REPO + '/dream/dream-write', *args], env=env, capture_output=True, text=True)


def answer(lines, extra=''):
    return '=== SUMMARY\n' + '\n'.join(lines) + '\n' + extra + '=== END\n'


try:
    put('bin/opencode', FAKE)
    os.chmod(T + '/bin/opencode', 0o755)
    put('models', 'light fake/model\n')
    put('list', f'*   # everything\n!{T}/clients/*\n')
    subprocess.run(['git', 'init', '-q', T + '/dreams'], check=True)
    for k, v in (('user.name', 't'), ('user.email', 't@t')):
        subprocess.run(['git', '-C', T + '/dreams', 'config', k, v], check=True)

    app, client, twin = repo('perso/app'), repo('clients/shop'), repo('oss/app')
    old = [f'- 2026-01-0{i}: fact {i}' for i in range(1, 7)]
    put('dreams/projects/app/MEMORY.md', '# app\n\n## Facts\n' + '\n'.join(old) + '\n')
    put('dreams/MEMORY.md', '# Shared\n')
    session(app, 'use API_KEY=abc123 and <think>x</think> and ghp_0123456789abcdef')
    session(client, 'CLIENTWORD')
    session(app, 'OWNOUTPUT', agent='dream-notes')
    session(app, 'BUILTIN', metadata={'homeMemoryMaintenance': True})
    session(app, 'CHILDWORD', parentID='ses0')

    # Corpus mode sends and writes nothing.
    r = run('', '--corpus')
    assert r.returncode == 0 and 'API_KEY=[redacted]' in r.stdout, r
    assert not get('sent') and not get('dreams/projects.json')

    # A torn answer, a mangled summary, a mass deletion: nothing written, read again.
    before, cursor = get('dreams/projects/app/MEMORY.md'), None
    for bad in ('=== SUMMARY\n' + '\n'.join(old),
                answer(old + ['tail of a page glued here']),
                answer(old[:1]),
                answer(old, '=== PAGE ../../x/MEMORY\nstolen\n').replace('../../x/', ''),
                ''):
        r = run(bad)
        assert r.returncode == 1 and 'nothing written' in r.stderr, (bad, r)
        assert get('dreams/projects/app/MEMORY.md') == before
        cursor = cursor or get('dreams/.dreams/last-run/app')
        assert int(cursor) < NOW - 3_600_000 and get('dreams/.dreams/last-run/app') == cursor, 'the cursor moved'
    sent = get('sent')
    assert 'fact 1' in sent and '--archived' in sent and 'fake/model' in sent
    for leak in ('abc123', 'ghp_0123', '<think>', 'CLIENTWORD', 'OWNOUTPUT', 'BUILTIN', 'CHILDWORD'):
        assert leak not in sent, f'{leak} was sent'

    # A good answer: the retired line moves, the page appears, the preference waits.
    assert not get('dreams/.dreams/scanned'), 'a failed run counts as read'
    r = run(answer(old[1:] + ['- 2026-02-01: new fact'], '=== PAGE Deploy Steps.md\nrun make\n=== USER\n- likes tea\n'))
    assert r.returncode == 0, r
    memory = get('dreams/projects/app/MEMORY.md')
    assert 'new fact' in memory and 'fact 1' not in memory
    assert 'fact 1' in get('dreams/projects/app/archive.md')
    assert 'run make' in get('dreams/projects/app/deploy-steps.md')
    assert 'likes tea' in get('dreams/PROPOSED.md') and 'likes tea' not in get('dreams/MEMORY.md')
    tracked = subprocess.run(['git', '-C', T + '/dreams', 'ls-files'], capture_output=True, text=True).stdout
    assert 'deploy-steps.md' in tracked and '.dreams' not in tracked, tracked

    # Already read: no second call.
    run(answer(['- x']))
    assert not get('sent'), 'a session was read twice'

    # Another folder with the same name gets its own notes.
    session(twin, 'twin', at=int(time.time() * 1000))
    time.sleep(0.01)
    r = run(answer(['- 2026-02-02: twin fact']))
    assert r.returncode == 0, r
    assert 'twin fact' in get('dreams/projects/app-2/MEMORY.md') and 'twin fact' not in get('dreams/projects/app/MEMORY.md')
    assert json.loads(get('dreams/projects.json')) == {'app': app, 'app-2': twin}

    # Too long: the last lines move to the archive, none disappears.
    long = [f'- 2026-02-03: {i} ' + 'x' * 180 for i in range(30)]
    session(twin, 'more', at=int(time.time() * 1000))
    time.sleep(0.01)
    assert run(answer(['- 2026-02-02: twin fact'] + long)).returncode == 0
    memory, archive = get('dreams/projects/app-2/MEMORY.md'), get('dreams/projects/app-2/archive.md')
    assert len(memory) < 3000 and all((l in memory) != (l in archive) for l in long)

    # A file written by hand holds more than a list: it stays whole in a page.
    hand = repo('perso/hand')
    put('dreams/projects/hand/MEMORY.md', '# hand\n\n## My own title\nprose\n- 2026-01-01: fact\n')
    session(hand, 'hi', at=int(time.time() * 1000))
    time.sleep(0.01)
    assert run(answer(['- 2026-01-01: fact'])).returncode == 0
    assert 'My own title\nprose' in get('dreams/projects/hand/memory-before-pages.md')
    print('ok: dream-write sends no client, no secret, and a bad answer changes nothing')
finally:
    shutil.rmtree(T)
