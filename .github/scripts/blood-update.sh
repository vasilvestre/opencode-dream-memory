#!/usr/bin/env bash
# Bump the Blood toolchain and official packages, then open a renovate-style pull request.
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$repo_root"

: "${GH_TOKEN:?GH_TOKEN is required}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"

target=${TARGET_VERSION:-}
if [ -z "$target" ]; then
    target=$(gh api repos/anomalyco/blood/releases/latest --jq .tag_name)
fi
target=${target#v}
if ! printf '%s\n' "$target" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$'; then
    echo "Invalid Blood version: $target" >&2
    exit 1
fi

mapfile -t manifests < <(git ls-files | grep -E '(^|/)package\.blood$' | grep -vE '(^|/)(\.blood|bench|film|node_modules)/' || true)
if [ "${#manifests[@]}" -eq 0 ]; then
    echo "No package.blood found" >&2
    exit 1
fi
mapfile -t locks < <(git ls-files | grep -E '(^|/)package\.lock$' | grep -vE '(^|/)(\.blood|bench|film|node_modules)/' || true)

versions=$( {
    for f in "${manifests[@]}"; do
        sed -nE 's/.*toolchain:[[:space:]]*"([^"]+)".*/\1/p' "$f"
    done
    for f in "${locks[@]}"; do
        grep -hoE 'refs/tags/v[0-9]+\.[0-9]+\.[0-9]+' "$f" | sed 's|.*/v||'
    done
} | sort -u | grep -v '^$' || true )
if [ "$(printf '%s\n' "$versions" | grep -c .)" -ne 1 ]; then
    echo "Expected one Blood version in manifests and lockfiles, found: $(printf '%s' "$versions" | tr '\n' ' ')" >&2
    exit 1
fi
current=$versions

if [ "$(printf '%s\n%s\n' "$current" "$target" | sort -V | tail -n 1)" = "$current" ]; then
    echo "Blood is already at $current (target $target)"
    exit 0
fi
echo "Updating Blood $current -> $target"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

gh release download "v$target" --repo anomalyco/blood \
    --pattern "blood-$target-linux-x86_64.tar.gz" \
    --pattern SHA256SUMS.txt --dir "$tmp"
(cd "$tmp" && grep -E "  blood-$target-linux-x86_64\.tar\.gz$" SHA256SUMS.txt | sha256sum -c -)
mkdir -p "$tmp/blood"
tar -xzf "$tmp/blood-$target-linux-x86_64.tar.gz" -C "$tmp/blood"
blood="$tmp/blood/blood"
[ -x "$blood" ] || { echo "Blood binary not found in the release archive" >&2; exit 1; }
export PATH="$(dirname "$blood"):$PATH"

for f in "${manifests[@]}"; do
    if grep -q 'toolchain:' "$f"; then
        sed -i -E "s/(toolchain:[[:space:]]*)\"[^\"]*\"/\1\"$target\"/" "$f"
    elif [ "$(wc -l < "$f")" -le 1 ]; then
        sed -i -E "s/^(Package[[:space:]]*\{[[:space:]]*)/\1toolchain: \"$target\", /" "$f"
    else
        awk -v v="$target" '{ print } /^[[:space:]]*entry:/ { print "    toolchain: \"" v "\"" }' "$f" > "$f.tmp"
        cat "$f.tmp" > "$f"
        rm -f "$f.tmp"
    fi
done

old_re=${current//./[.]}
while IFS= read -r file; do
    case "$file" in
        *package.lock|.github/workflows/*|*/bench/*|bench/*|*/film/*|film/*|*.json|*.tsv) continue ;;
    esac
    awk -v old="$old_re" -v new="$target" '{ if ($0 ~ /Node|benchmark|Median|median/) print; else { gsub(old, new); print } }' "$file" > "$file.tmp"
    cat "$file.tmp" > "$file"
    rm -f "$file.tmp"
done < <(git grep -Il -e "$current" -- . || true)

for lock in "${locks[@]}"; do
    dir=$(dirname "$lock")
    (cd "$dir" && "$blood" pkg update)
done

checks_cmd=${BLOOD_UPDATE_CHECKS:-blood check}
checks=failed
if bash -euo pipefail -c "$checks_cmd"; then
    checks=passed
fi

if [ "${DRY_RUN:-0}" = 1 ]; then
    echo "Dry run: checks $checks"
    git --no-pager diff --stat
    exit 0
fi

branch=${BLOOD_UPDATE_BRANCH:-renovate/anomalyco-blood}
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git checkout -B "$branch"
git add -u
git commit -m "chore(deps): update blood to v$target"
git push --force origin "HEAD:refs/heads/$branch"

if [ "$checks" = passed ]; then
    check_note="passed"
else
    check_note="failed; see the workflow log"
fi
body=$(cat <<EOF
Updates Blood from $current to $target.

Release notes: https://github.com/anomalyco/blood/releases/tag/v$target

Workflow checks: $check_note.
EOF
)
assignee="${GITHUB_REPOSITORY_OWNER:-${GITHUB_REPOSITORY%%/*}}"
number=$(gh pr list --repo "$GITHUB_REPOSITORY" --head "$branch" --json number --jq '.[0].number // empty')
if [ -n "$number" ]; then
    gh pr edit "$number" --repo "$GITHUB_REPOSITORY" --title "chore(deps): update blood to v$target" --body "$body" --add-assignee "$assignee"
else
    gh pr create --repo "$GITHUB_REPOSITORY" --base main --head "$branch" --title "chore(deps): update blood to v$target" --body "$body" --assignee "$assignee"
fi

[ "$checks" = passed ] || exit 1
