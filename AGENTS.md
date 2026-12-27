# AGENTS.md — maintainer instructions

Instructions for agents working in this repository.

## What this repo ships

Two things that share one purpose: giving an agent memory that survives a
session.

1. **The injection plugin** (`.opencode/plugins/dream-memory.js`) pushes a
   memory file into the system prompt on every LLM request.
2. **The dream job** (`dream/`) writes those memory files from past
   OpenCode sessions.

Neither depends on the other at runtime, but they are useless apart: the job
writes what the plugin reads.

## Layout

| Path | Role |
|---|---|
| `.opencode/plugins/dream-memory.js` | the hook and the `/dream` command, loaded by OpenCode |
| `dream/main.blood` | subcommands, reading sessions, calling the model |
| `dream/notes.blood` | checks an answer and merges it: the rules that protect the notes |
| `dream/store.blood` | files, project list, names, git |
| `dream/text.blood` | redaction, globs, JSONC |
| `dream/home_memory.blood` | the `experimental.home_memory` guard |
| `dream/agents/dream-notes.md` | the prompt, with every tool denied |
| `dream/systemd/` | the 04:30 timer |
| `scripts/check-plugin.mjs` | assertions on the hook: scope, isolation, budget, guard, skips |
| `scripts/check-dream.mjs` | the binary against a fake opencode: leaks, bad answers, twins, guard |
| `install.sh` | installs the plugin and the job; downloads the archive when piped |
| `package.json` | npm metadata; `main` and `exports` point at the plugin file |

## Hard rules

- **`/dream` stays read-only.** It runs `dream status` and sends one prompt; it
  never runs `dream`, `dream corpus` or `dream reset`, and it never switches the
  session agent or model. The command registers only when `ctx.command.transform`
  exists, and a failure there must not cost the memory hooks.
- **A session keeps one block.** The context hook runs on every request but the
  text must not change between two compactions: a changed system block throws away
  the prompt cache of the whole conversation behind it.
- **The hook must fail silent.** It runs on every request; an exception there
  breaks every request. Missing, empty or unreadable file means inject nothing.
- **The plugin and the job stay off under `experimental.home_memory`.** The
  built-in workspace replaces both, and running both duplicates the work and
  pays twice. The plugin injects nothing while the flag is on and logs one
  transition. `dream` and `dream corpus` exit 0 with a message on stderr;
  `status`, `reset` and `discover` stay usable. Resolve the flag like OpenCode:
  `OPENCODE_FLAGS` first, then the merged config documents, default off. Toggling
  must work on the next request with no restart, so cache only by file stamps
  and `OPENCODE_FLAGS`.
- **Child sessions and the dream agents skip by default.** The child detection
  matches `opencode-plain-style`: `parentID` without `fork`, or
  `metadata.parentSessionID`, cached once per session. A missing or failing
  lookup fails open. `skipSubagents: false` and `skipAgents` override the skip;
  `skipAgents: []` clears the default `dream-notes` entry.
- **The `compaction` hook adds context, never a summary.** It pushes into
  `event.system` and must never set `event.result`: the model writes the
  summary, and a bad one costs more than the call it saves.
- **The plugin id must stay unique.** OpenCode drops *every* plugin when two
  instances claim the same id, so a second copy of this file must not load.
- **`memoryBlock()` stays bounded.** Each part is cut on its own: shared memory
  at 1 000 characters, a project file at 3 000. Cuts land on a line boundary and
  report the dropped count. The sum is bounded by construction; never let one
  part borrow another's budget.
- **The model never writes a file.** `dream-notes` denies every tool and
  `dream` applies the answer. A line that leaves a summary goes to
  `archive.md`, a page only grows, a refused answer changes nothing and keeps the
  cursor. The one exception is a page above `PAGES_MAX`: `tidy` replaces it, after
  copying it to `.dreams/before-tidy`. Never let the model edit `$DREAM_HOME`.
- **`dream note` can land during a run.** Every read-then-write of the notes holds
  `notes.lock`, and `finish` merges what came in since. Never hold it during a
  model call.
- **One project per call.** A call carries the notes and sessions of one project,
  so nothing crosses from one client to another. Exclusions in `dream-projects`
  win over everything.
- **Shared memory is written by the user.** The job only adds to `PROPOSED.md`.
- **The writer knows the reader's cuts.** `SUMMARY_MAX` in `dream/notes.blood` stays
  below `PROJECT_MAX` in `dream-memory.js`. Change them together, with the README.
- **One name per project.** `dream` records name to directory in
  `projects.json` and the plugin reads it. Change `name_for` and `projectName`
  together.
- **The plugin file must stay tracked.** A global `~/.gitignore` entry for
  `.opencode` hides it, so a plain `git add -A` never stages it. After a fresh
  clone, `git ls-files .opencode` must list the plugin.
- **`opencode run --agent` does not apply the agent's `model`, and the run must
  stay archived.** Only an explicit `-m` applies the model, and only `--archived`
  keeps the scripted pass out of the session lists. Never remove either flag
  from `dream`.
- **The job never reads its own sessions.** They are output, not source;
  `dream` skips any session whose agent starts with `dream-`.
- **The memory file holds no secrets.** The corpus comes from real sessions; a
  password pasted in a chat must never reach `MEMORY.md`.
- **The install script never overwrites user data.** `MEMORY.md`,
  `dream-projects` and every `projects/<name>/MEMORY.md` are created only when
  missing. So is `dream-models`.
- **The timer stays off by default.** `--enable` exists, and a one-line install
  must not start a job that spends money.
- **`install.sh` must stay pipeable.** `curl ... | sh` gives it no directory, so
  `$ROOT/dream` is missing and it downloads the archive into a temp directory
  instead. Keep the `trap` that removes that directory, and keep the plugin copy
  skipping an existing symlink.

## Before you commit

```bash
git add -f .opencode/plugins/dream-memory.js   # a global .gitignore hides .opencode
npm test              # plugin checks, blood test, build, then the binary end to end
sh -n install.sh      # installer syntax
node --check .opencode/plugins/dream-memory.js
```

Run the hook test after any change to `dream-memory.js`, especially the
truncation and the missing-file paths: both are silent by design, so a
regression there produces no error, just lost memory.

## Testing the job by hand

```bash
dream corpus   # free: prints what would be sent
dream status   # free: read-only state
dream note "x" # free: writes one fact in the current project
dream          # one model call or more per project with new sessions
dream reset    # wipe memory and history, keep the config files
```

With `experimental.home_memory` on, `dream` and `dream corpus` print that they
are disabled and exit 0. Run them with `OPENCODE_FLAGS=-home_memory` to test
the job anyway, or turn the flag off in the config.

Point `DREAM_HOME` at a copy (`git clone ~/dreams /somewhere`) and copy
`dream-notes.md` to `/somewhere/.opencode/agents/` to try a change for real
without touching your notes.

## Loading the plugin locally

Symlink it into the discovery directory. Do **not** list its file path in
`plugins` in `opencode.jsonc`: OpenCode warns that a configured plugin path must
be a directory, and a path entry plus a discovery copy loads it twice.

```bash
ln -sf "$PWD/.opencode/plugins/dream-memory.js" ~/.config/opencode/plugins/dream-memory.js
```

Restart the service after editing the plugin: `opencode service restart`. A
running server caches the imported module, so a fresh `opencode run` can still
execute the previous version of the hook.

## Commits

Imperative subject, 72 characters or fewer, no trailing period. Say what
changed and why, not how. One commit per concern, and never mix the plugin and
the job in one unless they change together.

## Release

Published to npm as `@vasilvestre/opencode-dream-memory`. `package.json` points
its `main` and `exports` at `.opencode/plugins/dream-memory.js`, so the npm
tarball ships the same file the symlink loads.

**Bumping the version is the release decision.** Do it in the same commit as
the change:

```bash
npm version patch   # or minor, or major
git push --follow-tags
```

`.github/workflows/release.yml` publishes on every push to `main` when the
version in `package.json` is not on npm yet. It stops at "Skip when already
published" when the version is unchanged. Local use still goes through the
symlink or `install.sh`.

`ci.yml` runs the tests on every pull request and push. It does not publish.

The npm trusted publisher points at `vasilvestre/opencode-plain-style`,
workflow `release.yml`. Renaming the file breaks publishing until the trusted
publisher is updated on npmjs.com.
