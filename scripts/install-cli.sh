#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd -P)"
bin="${BIN_DIR:-$HOME/.local/bin}"
skills="${SKILLS_DIR:-$HOME/.agents/skills}"
node -e 'if (Number(process.versions.node.split(".")[0]) < 22) throw Error("Node 22+ required")'
mkdir -p "$bin" "$skills"
install_link() {
  if [[ -L "$2" && "$(readlink "$2")" == "$1" ]]; then return; fi
  if [[ -e "$2" || -L "$2" ]]; then
    echo "Refusing to overwrite $2" >&2
    exit 1
  fi
  ln -s "$1" "$2"
}
install_link "$repo/cli/imail.mjs" "$bin/imail"
install_link "$repo/skills/imail" "$skills/imail"
echo "Installed $bin/imail and $skills/imail"
