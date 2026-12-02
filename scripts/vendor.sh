#!/usr/bin/env bash
# Clone the reference repos at the versions package.json uses, into vendor/ (gitignored).
set -euo pipefail
cd "$(dirname "$0")/.."
version() { bun -e "console.log(require('./node_modules/$1/package.json').version)"; }
clone() { # name url tag
  if [ -d "vendor/$1/.git" ]; then
    git -C "vendor/$1" fetch -q --depth 1 origin tag "$3" && git -C "vendor/$1" checkout -q "$3"
  else
    git clone -q --depth 1 --branch "$3" "$2" "vendor/$1"
  fi
  echo "vendor/$1 at $3"
}
clone alchemy https://github.com/alchemy-run/alchemy.git "v$(version alchemy)"
clone effect https://github.com/Effect-TS/effect.git "effect@$(version effect)"
clone distilled https://github.com/alchemy-run/distilled.git "v$(version @distilled.cloud/proxmox)"
