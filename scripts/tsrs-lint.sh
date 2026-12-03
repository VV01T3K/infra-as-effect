#!/bin/sh
# oxlint's type-aware linter (package.json "lint"): tsrs's native binary in lint mode, started directly. tsrs's own
# launcher (node_modules/.bin/tsrs-lint) runs on Bun, which has neither `setBlocking` nor `execve`: the binary then
# writes to oxlint's pipe in non-blocking mode and garbles every report longer than the pipe's 64 KiB buffer.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
exe=$(bun --print "import('$root/node_modules/tsrs/lib/getExePath.js').then((module) => module.default())")
exec "$exe" --lint "$@"
