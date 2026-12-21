#!/bin/sh
# Two invariants the dream job must not lose: the corpus never carries the
# dream's own output or a labelled secret, and the deep pass runs behind a
# git preimage and never adds a project file. All fail silently in production,
# hence this check.
set -eu

repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
# The host may enable experimental.home_memory, which turns dream off. Pin the
# flag off and point XDG_CONFIG_HOME at an empty directory.
export OPENCODE_FLAGS=-home_memory
export XDG_CONFIG_HOME="$root/xdg"
mkdir -p "$XDG_CONFIG_HOME"
fake="$root/bin"
mkdir -p "$fake" "$root/home" "$root/repo/.git"

cat > "$fake/opencode" <<'EOF'
#!/bin/sh
case $1/$2 in
  session/list)
    printf '%s\n' '[{"id":"s1","updated":9999999999999},{"id":"s2","updated":9999999999999},{"id":"s3","updated":9999999999999}]'
    ;;
  session/export)
    case $3 in
      s1) printf '%s\n' '{"info":{"agent":"build"},"messages":[{"type":"user","text":"export API_KEY=abc123 then ok"},{"type":"assistant","content":[{"type":"text","text":"hello"}]}]}' ;;
      s2) printf '%s\n' '{"info":{"agent":"dream-light"},"messages":[{"type":"user","text":"self output"}]}' ;;
      s3) printf '{"info":{"agent":"build"},"messages":[{"type":"user","text":"trunc"\n' ;;
    esac
    ;;
  run/--agent)
    if [ "$3" = dream-deep ]; then
      if [ -n "${PLANT:-}" ]; then
        mkdir -p "$DREAM_HOME/projects/planted"
        : > "$DREAM_HOME/projects/planted/MEMORY.md"
        printf 'planted line\n' >> "$DREAM_HOME/projects/old/MEMORY.md"
      fi
      if [ -n "${MOVE:-}" ]; then
        printf 'moved fact\n' >> "$DREAM_HOME/projects/repo/MEMORY.md"
        printf '\n## Diary\n\n- Promoted 1 candidate(s) into memory.\n' >> "$DREAM_HOME/DREAMS.md"
        printf '# Deep Sleep\n\n- Promoted 1 candidate(s) into memory.\n' \
          > "$DREAM_HOME/dreaming/deep/$(date +%F).md"
      fi
    fi
    ;;
esac
EOF
chmod +x "$fake/opencode"

printf '%s\n' "$root/repo" > "$root/projects"
PATH="$fake:$PATH" DREAM_HOME="$root/home" DREAM_PROJECTS="$root/projects" \
  "$repo/dream/dream-corpus" > /dev/null 2> "$root/err"

corpus=$(find "$root/home/.dreams/session-corpus" -name '*.txt')
has() { grep -Fq "$1" "$corpus" || { echo "check-corpus: missing $1" >&2; exit 1; }; }
lacks() { ! grep -Fq "$1" "$corpus" || { echo "check-corpus: leaked $1" >&2; exit 1; }; }

has 'API_KEY=[redacted]'
lacks 'abc123'
lacks 'self output'
has 'Assistant: hello'
grep -Fq 'unreadable export' "$root/err" ||
  { echo "check-corpus: a broken export must be skipped, not fatal" >&2; exit 1; }

# Per-project cursor: adding a project after a run must backfill its history,
# while an already-run project must not re-ingest. One global cursor used to
# skip the new project's older sessions.
pc="$root/pc"
mkdir -p "$pc/home" "$pc/pa/.git" "$pc/pb/.git"
cat > "$pc/opencode" <<'EOF'
#!/bin/sh
now=$(( $(date +%s) * 1000 ))
case $1/$2 in
  session/list)
    case $PWD in
      */pa) printf '%s\n' "[{\"id\":\"pa-old\",\"updated\":$((now - 10*3600000))},{\"id\":\"pa-new\",\"updated\":$((now - 1*3600000))}]" ;;
      */pb) printf '%s\n' "[{\"id\":\"pb-old\",\"updated\":$((now - 10*3600000))}]" ;;
      */pd) printf '%s\n' "[{\"id\":\"pd-old\",\"updated\":$((now - 40*3600000))}]" ;;
    esac
    ;;
  session/export)
    case $3 in
      pa-old) printf '%s\n' '{"info":{"agent":"build"},"messages":[{"type":"user","text":"old pa line"}]}' ;;
      pa-new) printf '%s\n' '{"info":{"agent":"build"},"messages":[{"type":"user","text":"new pa line"}]}' ;;
      pb-old) printf '%s\n' '{"info":{"agent":"build"},"messages":[{"type":"user","text":"old pb line"}]}' ;;
      pd-old) printf '%s\n' '{"info":{"agent":"build"},"messages":[{"type":"user","text":"old pd line"}]}' ;;
    esac
    ;;
esac
EOF
chmod +x "$pc/opencode"
pccorpus="$pc/home/.dreams/session-corpus/$(date +%F).txt"
printf '%s\n' "$pc/pa" > "$pc/projects"
PATH="$pc:$PATH" DREAM_HOME="$pc/home" DREAM_PROJECTS="$pc/projects" \
  "$repo/dream/dream-corpus" >/dev/null 2>&1
[ "$(wc -l < "$pccorpus")" = 2 ] || { echo "check-corpus: first run should ingest 2 lines" >&2; exit 1; }
mkdir -p "$pc/home/.dreams/last-run"
date +%s%3N > "$pc/home/.dreams/last-run/pa"
printf '%s\n' "$pc/pa" "$pc/pb" > "$pc/projects"
PATH="$pc:$PATH" DREAM_HOME="$pc/home" DREAM_PROJECTS="$pc/projects" \
  "$repo/dream/dream-corpus" >/dev/null 2>&1
[ "$(grep -c 'old pa line' "$pccorpus")" = 1 ] ||
  { echo "check-corpus: an already-run project re-ingested its history" >&2; exit 1; }
[ "$(grep -c 'old pb line' "$pccorpus")" = 1 ] ||
  { echo "check-corpus: a newly added project's history was skipped" >&2; exit 1; }

# Catch-up window: DREAM_SINCE_HOURS raises the 24h floor, so sessions from a
# missed run are still ingested. The default must stay at 24h.
mkdir -p "$pc/pd/.git"
printf '%s\n' "$pc/pd" > "$pc/projects2"
pdc="$pc/home2/.dreams/session-corpus/$(date +%F).txt"
PATH="$pc:$PATH" DREAM_HOME="$pc/home2" DREAM_PROJECTS="$pc/projects2" \
  "$repo/dream/dream-corpus" >/dev/null 2>&1
! grep -Fq 'old pd line' "$pdc" ||
  { echo "check-corpus: a 40h session entered the default 24h window" >&2; exit 1; }
PATH="$pc:$PATH" DREAM_HOME="$pc/home2" DREAM_PROJECTS="$pc/projects2" DREAM_SINCE_HOURS=48 \
  "$repo/dream/dream-corpus" >/dev/null 2>&1
grep -Fq 'old pd line' "$pdc" ||
  { echo "check-corpus: DREAM_SINCE_HOURS did not widen the window" >&2; exit 1; }

# Preimage: a git data directory gets a commit before the deep pass. The pass
# may write a tracked project file but must keep every other write off the disk,
# so with PLANT=1 the fake opencode plants `projects/planted/MEMORY.md` and
# appends to the untracked `projects/old/MEMORY.md`; the run has to undo both
# and exit non-zero.
data="$root/data"
mkdir -p "$data/dreaming/light"
git -C "$data" init -q
printf '# Memory\n' > "$data/MEMORY.md"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git -C "$data" add -A && git -C "$data" commit -qm init

cat > "$root/corpus-bin" <<EOF
#!/bin/sh
mkdir -p "$data/.dreams/session-corpus" "$data/dreaming/light"
echo x > "$data/.dreams/session-corpus/\$(date +%F).txt"
echo '# Light' > "$data/dreaming/light/\$(date +%F).md"
EOF
chmod +x "$root/corpus-bin"
printf '%s\n' "$root/repo" > "$root/plist"
mkdir -p "$data/projects/old"
printf '# old\n' > "$data/projects/old/MEMORY.md"

if PATH="$fake:$PATH" PLANT=1 DREAM_HOME="$data" DREAM_PROJECTS="$root/plist" \
  DREAM_CORPUS_BIN="$root/corpus-bin" "$repo/dream/dream" > /dev/null 2>&1; then
  echo "check-corpus: a reverted pass exited 0" >&2
  exit 1
fi

[ -f "$data/projects/repo/MEMORY.md" ] ||
  { echo "check-corpus: dream removed a tracked project file" >&2; exit 1; }
[ ! -e "$data/projects/planted/MEMORY.md" ] ||
  { echo "check-corpus: dream kept a project file the deep pass created" >&2; exit 1; }
[ "$(cat "$data/projects/old/MEMORY.md")" = '# old' ] ||
  { echo "check-corpus: dream kept a write to an untracked project file" >&2; exit 1; }

git -C "$data" log --oneline | grep -Fq 'dream: before deep' ||
  { echo "check-corpus: no preimage commit before the deep pass" >&2; exit 1; }
! git -C "$data" ls-files | grep -q '^\.dreams/' ||
  { echo "check-corpus: the corpus entered git" >&2; exit 1; }

# Tracked move: the pass writes a second tracked project's file. The run must
# keep that file, advance the cursor and leave the report in place, so a restore
# that fired on a clean run fails here.
ok="$root/ok"
mkdir -p "$ok/home/projects/old" "$ok/home/dreaming/light"
git -C "$ok/home" init -q
printf '# Memory\n' > "$ok/home/MEMORY.md"
printf '# old\n' > "$ok/home/projects/old/MEMORY.md"
cat > "$ok/corpus-bin" <<EOF
#!/bin/sh
mkdir -p "$ok/home/.dreams/session-corpus" "$ok/home/dreaming/light"
echo x > "$ok/home/.dreams/session-corpus/\$(date +%F).txt"
echo '# Light' > "$ok/home/dreaming/light/\$(date +%F).md"
EOF
chmod +x "$ok/corpus-bin"
printf '%s\n' "$root/repo" > "$ok/plist"
PATH="$fake:$PATH" MOVE=1 DREAM_HOME="$ok/home" DREAM_PROJECTS="$ok/plist" \
  DREAM_CORPUS_BIN="$ok/corpus-bin" "$repo/dream/dream" > /dev/null 2>&1 ||
  { echo "check-corpus: a tracked write made the pass fail" >&2; exit 1; }
grep -Fq 'moved fact' "$ok/home/projects/repo/MEMORY.md" ||
  { echo "check-corpus: dream dropped a write to a tracked project file" >&2; exit 1; }
[ -f "$ok/home/.dreams/last-run/repo" ] ||
  { echo "check-corpus: a successful pass did not advance the cursor" >&2; exit 1; }
! grep -Fq 'Reverted' "$ok/home/dreaming/deep/$(date +%F).md" ||
  { echo "check-corpus: a tracked write was reverted" >&2; exit 1; }

# Failure path: the pass edits a file then exits non-zero. The restore must run
# anyway, or the planted write outlives a crash.
fail="$root/fail"
mkdir -p "$fail/home/projects/old" "$fail/home/dreaming/light"
git -C "$fail/home" init -q
printf '# Memory\n' > "$fail/home/MEMORY.md"
printf '# old\n' > "$fail/home/projects/old/MEMORY.md"
git -C "$fail/home" add -A && git -C "$fail/home" commit -qm init
cat > "$fail/opencode" <<'EOF2'
#!/bin/sh
case $1/$2 in
  run/--agent)
    if [ "$3" = dream-deep ]; then
      printf 'planted line\n' >> "$DREAM_HOME/projects/old/MEMORY.md"
      mkdir -p "$DREAM_HOME/projects/planted"
      : > "$DREAM_HOME/projects/planted/MEMORY.md"
      printf '\n## Diary\n\n- Promoted 1 candidate(s) into memory.\n' >> "$DREAM_HOME/DREAMS.md"
      printf '# Deep Sleep\n\n- Promoted 1 candidate(s) into memory.\n' \
        > "$DREAM_HOME/dreaming/deep/$(date +%F).md"
      exit 1
    fi ;;
esac
EOF2
chmod +x "$fail/opencode"
cat > "$fail/corpus-bin" <<EOF2
#!/bin/sh
mkdir -p "$fail/home/.dreams/session-corpus" "$fail/home/dreaming/light"
echo x > "$fail/home/.dreams/session-corpus/\$(date +%F).txt"
echo '# Light' > "$fail/home/dreaming/light/\$(date +%F).md"
EOF2
chmod +x "$fail/corpus-bin"
printf '%s\n' "$root/repo" > "$fail/plist"
PATH="$fail:$PATH" DREAM_HOME="$fail/home" DREAM_PROJECTS="$fail/plist" \
  DREAM_CORPUS_BIN="$fail/corpus-bin" DREAM_MODELS=/dev/null \
  "$repo/dream/dream" >/dev/null 2>&1 || true
[ ! -e "$fail/home/projects/planted/MEMORY.md" ] ||
  { echo "check-corpus: a crash after a planted write was not undone" >&2; exit 1; }
[ "$(cat "$fail/home/projects/old/MEMORY.md")" = '# old' ] ||
  { echo "check-corpus: a crash after a write to an untracked file was not undone" >&2; exit 1; }
! grep -Fq 'Promoted 1' "$fail/home/DREAMS.md" 2>/dev/null ||
  { echo "check-corpus: a crash kept the rolled-back diary entry" >&2; exit 1; }
deepf="$fail/home/dreaming/deep/$(date +%F).md"
! grep -Fq 'Promoted 1' "$deepf" 2>/dev/null ||
  { echo "check-corpus: a crash kept a report of rolled-back facts" >&2; exit 1; }
grep -Fq 'Reverted' "$deepf" ||
  { echo "check-corpus: the reverted report does not say so" >&2; exit 1; }
[ ! -e "$fail/home/.dreams/last-run/repo" ] ||
  { echo "check-corpus: a failed pass advanced the cursor" >&2; exit 1; }

# Failed restore: the copy back cannot run (a full disk or a permission error).
# The snapshot must then survive the EXIT trap, or the only complete copy is
# gone. A read-only home stands in for a full disk, so this part needs a
# non-root user.
if [ "$(id -u)" -ne 0 ]; then
  fail2="$root/fail2"
  mkdir -p "$fail2/home/projects/old" "$fail2/home/dreaming/light" "$fail2/tmp"
  printf '# Memory\n' > "$fail2/home/MEMORY.md"
  printf '# old\n' > "$fail2/home/projects/old/MEMORY.md"
  cat > "$fail2/opencode" <<'EOF3'
#!/bin/sh
case $1/$2 in
  run/--agent)
    if [ "$3" = dream-deep ]; then
      printf 'planted line\n' >> "$DREAM_HOME/projects/old/MEMORY.md"
      chmod 555 "$DREAM_HOME"
      exit 1
    fi ;;
esac
EOF3
  chmod +x "$fail2/opencode"
  cat > "$fail2/corpus-bin" <<EOF3
#!/bin/sh
mkdir -p "$fail2/home/.dreams/session-corpus" "$fail2/home/dreaming/light"
echo x > "$fail2/home/.dreams/session-corpus/\$(date +%F).txt"
echo '# Light' > "$fail2/home/dreaming/light/\$(date +%F).md"
EOF3
  chmod +x "$fail2/corpus-bin"
  printf '%s\n' "$root/repo" > "$fail2/plist"
  TMPDIR="$fail2/tmp" PATH="$fail2:$PATH" DREAM_HOME="$fail2/home" \
    DREAM_PROJECTS="$fail2/plist" DREAM_CORPUS_BIN="$fail2/corpus-bin" \
    DREAM_MODELS=/dev/null "$repo/dream/dream" >/dev/null 2>&1 || true
  chmod 755 "$fail2/home"
  snap=$(find "$fail2/tmp" -mindepth 1 -maxdepth 1 -type d | head -n 1)
  [ -n "$snap" ] ||
    { echo "check-corpus: a failed restore deleted the pre-pass snapshot" >&2; exit 1; }
  [ "$(cat "$snap/MEMORY.md")" = '# Memory' ] ||
    { echo "check-corpus: the kept snapshot is not the pre-pass copy" >&2; exit 1; }
  [ "$(cat "$snap/projects/old/MEMORY.md")" = '# old' ] ||
    { echo "check-corpus: the kept snapshot lost an untracked project file" >&2; exit 1; }
  rm -rf "$fail2/tmp"
fi

echo 'ok: corpus filter, redaction, torn export, preimage'
