#!/bin/sh
set -eu
cd "$(git rev-parse --show-toplevel)"

# Audit the pushed commit even when the working tree has different lockfiles.
if [ "$#" -gt 0 ]; then
  commit=$(git rev-parse --verify --end-of-options "$1^{commit}")
  snapshot=$(mktemp -d "${TMPDIR:-/tmp}/berth-audit.XXXXXX")
  trap 'rm -rf -- "$snapshot"' 0
  mkdir "$snapshot/ui"
  for file in package.json pnpm-lock.yaml pnpm-workspace.yaml ui/package.json ui/pnpm-lock.yaml ui/pnpm-workspace.yaml; do
    git show "$commit:$file" > "$snapshot/$file"
  done
  cd "$snapshot"
fi

status=0
printf '%s\n' 'Auditing the root lockfile.'
pnpm audit --audit-level high || status=1
printf '%s\n' 'Auditing the UI lockfile.'
pnpm --dir ui audit --audit-level high || status=1
if [ "$status" -ne 0 ]; then
  printf '%s\n' 'Dependency audit failed. Review the findings and rerun pnpm check:audit.' >&2
fi
exit "$status"
