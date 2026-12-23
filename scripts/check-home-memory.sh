#!/bin/sh
# dream disables itself while OpenCode enables experimental.home_memory: the
# built-in workspace replaces it, and two nightly passes would write and pay
# twice. The guard must exit 0, say why on stderr and write nothing, whether
# the flag comes from OPENCODE_FLAGS or a config file. status, reset and
# discover stay usable.
set -eu

repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT

mkdir -p "$root/home" "$root/xdg" "$root/bin" "$root/project/.git"
printf '%s\n' "$root/project" > "$root/projects"

cat > "$root/bin/opencode" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >> "$root/opencode-ran"
exit 0
EOF
chmod +x "$root/bin/opencode"

# A fake corpus builder that leaves a mark if dream ever reaches it.
cat > "$root/corpus-bin" <<EOF
#!/bin/sh
: > "$root/corpus-ran"
mkdir -p "\$DREAM_HOME/.dreams/session-corpus"
echo line > "\$DREAM_HOME/.dreams/session-corpus/\$(date +%F).txt"
EOF
chmod +x "$root/corpus-bin"

# Run dream with a clean environment. The first argument is OPENCODE_FLAGS, so
# the host's value cannot leak into a test.
run_dream() {
  flags=$1
  shift
  OPENCODE_FLAGS="$flags" HOME="$root/home" XDG_CONFIG_HOME="$root/xdg" \
    PATH="$root/bin:$PATH" DREAM_HOME="$root/dream" \
    DREAM_PROJECTS="$root/projects" DREAM_CORPUS_BIN="$root/corpus-bin" \
    "$repo/dream/dream" "$@"
}

fail() { echo "check-home-memory: $1" >&2; exit 1; }

# Flag on: both the default run and corpus exit 0 and touch nothing.
status=0
run_dream home_memory > "$root/out1" 2> "$root/err1" || status=$?
[ "$status" -eq 0 ] || fail "dream exited $status under OPENCODE_FLAGS=home_memory"
grep -Fq 'disabled while experimental.home_memory' "$root/err1" ||
  fail "dream did not say it is disabled"
[ ! -e "$root/dream" ] || fail "dream wrote under DREAM_HOME while disabled"
[ ! -e "$root/corpus-ran" ] || fail "dream ran the corpus builder while disabled"
[ ! -e "$root/opencode-ran" ] || fail "dream called opencode while disabled"

status=0
run_dream home_memory corpus > "$root/out2" 2> "$root/err2" || status=$?
[ "$status" -eq 0 ] || fail "dream corpus exited $status under OPENCODE_FLAGS=home_memory"
grep -Fq 'disabled while experimental.home_memory' "$root/err2" ||
  fail "dream corpus did not say it is disabled"
[ ! -e "$root/dream" ] || fail "dream corpus wrote under DREAM_HOME while disabled"
[ ! -e "$root/corpus-ran" ] || fail "dream corpus ran the corpus builder while disabled"

# Config on: a JSONC project-independent global config enables the same guard.
mkdir -p "$root/xdg/opencode"
cat > "$root/xdg/opencode/opencode.jsonc" <<'EOF'
{
  // the built-in workspace replaces dream
  "experimental": {
    "home_memory": true,
  },
}
EOF
status=0
run_dream '' > "$root/out3" 2> "$root/err3" || status=$?
[ "$status" -eq 0 ] || fail "dream exited $status under a config flag"
grep -Fq 'disabled while experimental.home_memory' "$root/err3" ||
  fail "dream did not say it is disabled under a config flag"
[ ! -e "$root/dream" ] || fail "dream wrote under DREAM_HOME under a config flag"
[ ! -e "$root/corpus-ran" ] || fail "dream ran the corpus builder under a config flag"

status=0
run_dream '' corpus > "$root/out3b" 2> "$root/err3b" || status=$?
[ "$status" -eq 0 ] || fail "dream corpus exited $status under a config flag"
grep -Fq 'disabled while experimental.home_memory' "$root/err3b" ||
  fail "dream corpus did not say it is disabled under a config flag"
[ ! -e "$root/dream" ] || fail "dream corpus wrote under DREAM_HOME under a config flag"

# -home_memory overrides the config, so the job runs.
status=0
run_dream -home_memory > "$root/out4" 2> "$root/err4" || status=$?
[ "$status" -eq 0 ] || fail "dream exited $status when -home_memory overrides the config"
! grep -Fq 'disabled while' "$root/err4" ||
  fail "a -home_memory flag did not override the config"
[ -f "$root/corpus-ran" ] || fail "dream did not run when -home_memory overrides the config"
[ -s "$root/opencode-ran" ] || fail "dream did not run its agents when -home_memory overrides the config"
! grep -Fv -- '--archived' "$root/opencode-ran" | grep -Fq . ||
  fail "dream called opencode without --archived"

# status stays usable while home_memory is enabled.
printf '# Shared\n' > "$root/dream/MEMORY.md"
status=0
run_dream home_memory status > "$root/out5" 2> "$root/err5" || status=$?
[ "$status" -eq 0 ] || fail "dream status exited $status under home_memory"
grep -Fq 'root:' "$root/out5" || fail "dream status printed no state"
! grep -Fq 'disabled while' "$root/err5" || fail "dream status was blocked by home_memory"

# discover stays usable: it reaches its own checks instead of the guard. On a
# host without sqlite3 it stops at the sqlite3 check, otherwise at the missing
# database; either way the guard did not intercept it.
status=0
run_dream home_memory discover > "$root/out6" 2> "$root/err6" || status=$?
[ "$status" -eq 1 ] || fail "dream discover should stop on its own checks (got $status)"
[ -s "$root/err6" ] || fail "dream discover printed no error"
! grep -Fq 'disabled while' "$root/err6" || fail "dream discover was blocked by home_memory"

# reset stays usable while home_memory is enabled.
mkdir -p "$root/dream/.dreams" "$root/dream/projects"
printf '# Memory\n' > "$root/dream/MEMORY.md"
status=0
run_dream home_memory reset --yes > "$root/out7" 2> "$root/err7" || status=$?
[ "$status" -eq 0 ] || fail "dream reset exited $status under home_memory"
grep -Fq 'reset done' "$root/err7" || fail "dream reset did not run under home_memory"
[ -f "$root/dream/MEMORY.md" ] || fail "dream reset left no fresh memory file"

echo 'ok: dream disables itself under experimental.home_memory, status/reset/discover stay usable'
