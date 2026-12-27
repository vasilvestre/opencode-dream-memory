# opencode-dream-memory

This project is not built by the OpenCode team and is not affiliated with it in any way.

Only OpenCode v2 is supported. OpenCode v1 is not.

Two pieces that give an OpenCode agent memory across sessions:

1. **A plugin** that injects memory files into the system prompt of every
   request, so the memory survives context compaction.
2. **A nightly job** that writes those files from past sessions.

`AGENTS.md` does not survive compaction. When a session gets long, OpenCode
summarizes the conversation and the instructions file goes with it. A plugin
hook runs on every agent-loop request, so the same block is re-sent each turn.

The plugin also registers the `compaction` hook, so the memory reaches the
request that writes the summary. The model still writes the summary; the plugin
only adds context. Without that hook, a long session could compact away the
memory it just read.

## Install

Requirements: `opencode` and [`blood`](https://github.com/anomalyco/blood)
(it compiles `dream` during the install) on `PATH`, `curl` or `wget` to download, and
systemd for the timer.

```bash
curl -fsSL https://raw.githubusercontent.com/vasilvestre/opencode-dream-memory/main/install.sh | sh
```

One command installs both pieces. The plugin lands in
`~/.config/opencode/plugins`, the job in `$BIN_DIR` (default `~/.local/bin`)
next to its agent and two systemd user units. Then restart the service to
load the plugin:

```bash
opencode service restart
```

Do **not** also list the plugin file path in `plugins` in `opencode.jsonc`:
OpenCode warns that a configured plugin path must be a directory, and a path
entry placed next to a discovered copy loads the plugin twice. Two instances
with the same id make OpenCode drop every plugin.

The installer leaves the nightly timer disabled on purpose. `dream` spends
at least one model call per project with new sessions, and a one-line install cannot ask a question, so a
job that spends money must not start by itself. Enable it once a manual run
looks right, with `-s --` passing the flag to the script:

```bash
curl -fsSL https://raw.githubusercontent.com/vasilvestre/opencode-dream-memory/main/install.sh | sh -s -- --enable
```

The installer also creates `~/dreams` with `MEMORY.md`, an empty `projects/`
tree, an empty project list and a commented `dream-models` file. It
rewrites the unit's `ExecStart` to the chosen `BIN_DIR`, and it never overwrites
`MEMORY.md`, `dream-projects`, `dream-models` or a project memory file. An existing symlink at
`~/.config/opencode/plugins/dream-memory.js` stays as it is, so a clone that
symlinks its own copy keeps working.

When `~/dreams` is a git repository, every run commits before it starts and
after each project, so `git -C ~/dreams log -p` shows what a run changed.

If `opencode` is not on the systemd default `PATH`, write its directory to
`~/.config/dream.env`, which the unit reads when present:

```bash
echo 'PATH=/opt/opencode/bin:/usr/local/bin:/usr/bin:/bin' > ~/.config/dream.env
```

### Plugin only, from npm

The plugin is published on its own. This installs no nightly job:

```bash
opencode plugin add @vasilvestre/opencode-dream-memory
```

### From a clone instead

```bash
git clone https://github.com/vasilvestre/opencode-dream-memory
cd opencode-dream-memory
sh install.sh            # install, timer stays disabled
sh install.sh --enable   # install, then enable and start the 04:30 timer
```

The clone itself is what to symlink when you want the plugin to track edits:

```bash
ln -sf "$PWD/.opencode/plugins/dream-memory.js" ~/.config/opencode/plugins/dream-memory.js
```

## Memory layout

```
~/dreams/
  MEMORY.md                      facts for every project, injected everywhere
  PROPOSED.md                    facts waiting for you to move them there
  projects.json                  which directory each project name belongs to
  projects/homelab/MEMORY.md     summary of one project, injected there only
  projects/homelab/<topic>.md    detail, read by the agent when it needs it
  projects/homelab/archive.md    lines that left the summary
  .dreams/                       cursors and lock, gitignored
```

## How a run works

For each followed project with new sessions, `dream` sends the model the current
notes and the new conversations, in slices of 25 000 characters, one call at a
time. The model has no tools: it only answers with text. `dream` checks that
answer and writes the files itself:

- a line that leaves the summary moves to `archive.md`, it is never deleted;
- a page only grows, until it passes 20 000 bytes. It is then rewritten shorter
  in one extra call, and the text before stays in `.dreams/before-tidy/`;
- an incomplete answer, or one that drops more than a third of the summary, is
  refused: nothing is written and the next run reads the same sessions again;
- the summary stays under 2 800 characters, the overflow goes to `archive.md`;
- a preference that looks true everywhere waits in `PROPOSED.md`. Only you write
  the shared `MEMORY.md`.

A refused or failed project makes the run exit non-zero, so the timer reports
it. The other projects are still written.

### Keep something now

```bash
dream note "the staging port is 8123"        # top of this project's summary, no model call
dream note --everywhere "prefers short answers"   # waits in PROPOSED.md
```

The injected block tells the agent to run it when you ask it to remember
something. Secrets are redacted, and a project that `dream-projects` excludes is
refused.

### Which projects

`~/.config/opencode/dream-projects` holds one path or glob per line. `*` also
crosses `/`. A line starting with `!` excludes, and an exclusion always wins:

```
*
!~/work/*
```

A glob never reaches `/tmp`, `~/.cache`, `~/.local` or `~/dreams`. A worktree
counts as its main repository. Run `dream corpus` to see exactly what would be
sent before any model is called.

## What the plugin injects

Two files, read once per session and again after a compaction:

| File | Content | Cut at |
|---|---|---|
| `~/dreams/MEMORY.md` | facts true in every project | 1 000 characters |
| `~/dreams/projects/<name>/MEMORY.md` | facts about the current project | 3 000 characters |

The block also lists the names of the project's other pages, so the agent knows
what it can read. Their content is not injected.

`<name>` is the base name of the project directory: `~/homelab` reads
`projects/homelab/MEMORY.md`. A second folder with the same base name gets
`<name>-2`, recorded in `projects.json`, so two projects never share notes. A folder you move keeps its
notes when it is the same repository under the same name and the old place no longer holds it.
OpenCode creates one plugin instance per project location, so the hook knows
which project it serves; a worktree uses the name of its main repository.

The block opens with a header saying the content comes from a nightly pass and
may be stale. Top-level titles are dropped. A part that is missing, empty or
unreadable contributes nothing: the hook runs on every request, so it fails
silent instead of breaking the session. Move the whole tree with `DREAM_HOME`.

Nothing is injected when both parts are empty.

## When OpenCode has `home_memory` enabled

OpenCode's `experimental.home_memory` flag builds its own memory workspace.
Running both would duplicate the work and pay twice. While the flag is on, the
plugin injects nothing and `dream` exits 0 with a message on stderr.

The plugin resolves the flag on every request, so toggling it needs no
restart. The order is:

1. `OPENCODE_FLAGS` (`home_memory`, `-home_memory`, or `all`).
2. The merged config documents: global `opencode.jsonc` or `opencode.json`
   under `$XDG_CONFIG_HOME/opencode`, then project configs from the filesystem
   root down to the project directory, then `.opencode/opencode.jsonc` or
   `.opencode/opencode.json` in the same order, then `/etc/opencode`.
3. Off by default.

The last `experimental.home_memory` wins. `experimental.all_flags: true`
enables the flag when no document sets `home_memory` itself. JSONC comments and
trailing commas parse. The plugin caches the answer per directory and checks
file stamps and `OPENCODE_FLAGS` on each request, so it does not re-parse every
config file on every turn.

`dream status`, `dream reset` and `dream discover` still work while the flag is
on. The `dream` run and `dream corpus` exit 0 before doing any work or spending
model calls.

## Who gets the memory

Child and subagent sessions are skipped by default. They return tool notes,
review findings or search results, not user-facing prose, so the memory copy is
wasted tokens. The dream job's own agent (`dream-notes`) is
skipped too: it already receives the notes it works on.

Two plugin options change this. Set them in the object form in
`opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "@vasilvestre/opencode-dream-memory",
      "options": {
        "skipSubagents": false,
        "skipAgents": ["dream-notes", "my-agent"]
      }
    }
  ]
}
```

- `skipSubagents` defaults to `true`. Set it to `false` to inject into child
  sessions.
- `skipAgents` accepts a name or an array of names. It defaults to
  `["dream-notes"]`. Set `skipAgents: []` to clear it.

A child session has a `parentID` without `fork`, or a metadata field named
`parentSessionID`. A missing or failing session lookup fails open: the plugin
injects rather than drop memory. The lookup is cached once per session.

## Privacy

The model receives your real sessions: up to 4 000 characters per message and
40 000 per session, sent to whichever model `dream` runs.

- Read the output of `dream corpus` before enabling the timer, and again after
  any session where you pasted something sensitive.
- The dream's own sessions are skipped. Labelled secrets, known key prefixes and
  long random-looking strings are redacted, in what is sent and in the answer.
  This is a net, not a guarantee.
- `opencode session export --sanitize` is not an option: it replaces every
  message with `[redacted:text:...]`, which makes the corpus useless.
- For a private setup, set a local model in `~/.config/opencode/dream-models`
  (see below), or set `DREAM_HOME` on an encrypted volume and skip the timer.
- The dream job is instructed never to write secrets into a memory file, and the
  plugin injects those files into every request. A secret that reaches one is
  re-sent on every turn.

### Which model

`dream` reads the `notes` line of `~/.config/opencode/dream-models`, tried left
to right:

```
notes opencode-go/deepseek-v4.1-flash opencode-go/deepseek-v4-pro
```

A `light` line from an older version still works when `notes` is missing. With
neither, the script uses the two paid models above. A free model may train on
its input, and a nightly job that silently falls back to one sends your session
text there.

Do not set the model in `dream/agents/*.md` for the job: `dream` passes `-m`,
and that flag beats the agent's pinned model. Override the file path with
`DREAM_MODELS`.

## Limits

- Each part is cut on its own: 1 000 characters for shared memory, 3 000 for a
  project file. Past that, the tail is dropped on a line boundary and the block
  says how much was dropped.
- The writer keeps a summary under 2 800 characters, below the cut.
- One project's memory cannot squeeze out another's: the files share no budget.
- Every model call passes `--archived`, so the dream sessions stay out of your
  session lists.
- A run takes a lock on `$DREAM_HOME/.dreams/run.lock`. A second run exits at
  once instead of interleaving writes, so the 04:30 timer cannot collide with a
  manual run.
- A project resumes after its last successful run, up to 14 days back. A project
  seen for the first time starts 24 hours back; `DREAM_SINCE_HOURS=96 dream`
  widens that to 96 hours.
- Pages are never shortened by the job. Tidy them by hand when they get long.
- A running session keeps the notes it started with. New notes show up in the
  next session, or after a compaction. The block is still part of every request,
  because a model call resends the whole context; keeping it identical is what
  keeps the prompt cache valid. A server restart reads the files again.

## Commands

| Command | What it does |
|---|---|
| `dream` | reads new sessions and writes the notes |
| `dream corpus` | prints what would be sent, no model, no write |
| `dream status` | one screen of state, read-only |
| `dream discover` | lists the projects with recent sessions that the list does not follow |
| `dream reset` | deletes every note and cursor under `DREAM_HOME` |

`dream reset` asks for confirmation; add `--yes` to skip it. It never touches
your projects, and it refuses a `DREAM_HOME` that does not look like a dream
home. When `$DREAM_HOME` is a git repo, the preimage commits keep the old
content one `git checkout` away.

It is one binary, written in Blood; the sources are in `dream/*.blood`. Build it
in a clone with `npm run build`. Blood breaks compatibility between releases, so
`dream/package.blood` pins the version.

The plugin also registers the `/dream` slash command. It asks the model to
summarize the state printed by `dream status` in three lines and name the one
thing that looks wrong or missing. It runs the binary built in a clone, else `dream` from
`PATH`.
The command is read-only and never starts the job.

## Test

```bash
npm test
```

The plugin checks: both hooks register, missing files inject nothing, shared
memory alone injects one block, the current project's file is appended after it
while another project's stays out, an oversized file is truncated without the
whole block growing, titles are dropped, the `compaction` hook injects the same
block as the `context` hook, and it never sets `result`. It also checks the
`experimental.home_memory` guard from `OPENCODE_FLAGS` and config documents,
JSONC parsing, project config precedence, toggling back on the next request,
the one-time transition log, the child session and dream agent skips, and the
options that override them. It also checks that the `/dream` command registers,
embeds the status output in one prompt, and that a broken command API does not
cost the memory hooks. Then `scripts/check-dream.mjs` runs the binary against a
fake `opencode`: excluded projects, child sessions and secrets are never sent, a
torn or lossy answer changes nothing, no summary line disappears, a session is
not read twice, and two folders with the same name keep separate notes. It also proves
that `dream` and `dream corpus` do nothing while `home_memory` is on. `blood test`
covers the parsing and merging rules.

## Licence

MIT.
