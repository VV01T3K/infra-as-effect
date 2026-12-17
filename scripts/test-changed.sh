#!/bin/sh
# `bun run test:changed [base]`: the tests a change affects, for working between full checks. `bun test --changed`
# follows TypeScript imports only, so a change it can't trace runs the whole suite: image contexts, patches,
# dependencies, test settings, files that tests start as programs or read as files (fixtures they import are traced),
# and deleted files (Bun ignores deletions). The full check (`bun run check`) stays the gate before a merge. Neither
# runs `*.lab.test.ts` (`bun run lab:check`).
set -eu
base=${1:-origin/main}
untraced="images patches package.json bun.lock bunfig.toml test/fixtures/hold-dev-guests.ts test/lib/State/fixtures test/Platform/app"
# shellcheck disable=SC2086 # the paths are a fixed list without spaces
changed=$(git diff --name-only "$base" -- $untraced)
# shellcheck disable=SC2086
untracked=$(git ls-files --others --exclude-standard -- $untraced)
deleted=$(git diff --name-only --no-renames --diff-filter=D "$base")
if [ -n "$changed$untracked$deleted" ]; then
  echo "test:changed: a change since $base that imports can't trace (images, patches, dependencies, a program or file a test starts or reads, or a deletion); running every test" >&2
  exec bun test --parallel=8 --timings=test/timings.json --path-ignore-patterns='**/*.lab.test.ts'
fi
exec bun test --changed="$base" --parallel=8 --timings=test/timings.json --path-ignore-patterns='**/*.lab.test.ts'
