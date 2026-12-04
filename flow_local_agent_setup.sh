#!/bin/sh
# Flow Studio local agent, set up on macOS: finds a Node.js to run it with, fetches one for the
# agent alone when this computer has none, then hands everything it was given to the agent.
#
#   sh flow_local_agent_setup.sh install --server https://flow-studio.example.com --token <personal token> [--folder <a folder>]
#   sh flow_local_agent_setup.sh --server ... --token ...        (this once, while the window is open)
#   sh flow_local_agent_setup.sh uninstall
#
# The Node.js it fetches is the official build, checked against the checksum written below, and
# kept in the agent's own folder (~/Library/Application Support/FlowStudio/runtime). Nothing is
# installed for the rest of the computer, no password is asked, and `uninstall` takes it away.
# A Node.js 18 or later already on this computer is used as it is and nothing is fetched.
# FLOW_LOCAL_AGENT_OWN_NODE=1 uses the agent's own even so; FLOW_NODE_DIST names another place
# that serves the same files (a mirror inside the company).
#
# The agent answers with Claude Code or Gemini CLI. On a computer that has neither, Claude Code
# is installed with Anthropic's own installer (https://claude.ai/install.sh, into the person's
# own folder, no password), and a Claude Code that is not signed in is signed in here, in the
# browser. `uninstall` leaves Claude Code where it is: it is the person's program, not the
# agent's. FLOW_LOCAL_AGENT_NO_CLAUDE=1 leaves all of this out; FLOW_CLAUDE_INSTALL names
# another place that serves the installer.
set -eu

NODE_VERSION="v26.13.1"
NODE_SUM_arm64="aec2514ea1ceb2ba52455e9ec65986f6749a06dd759e5db2a72e6889668c9735"
NODE_SUM_x64="82bb96078a24ca50b9c9a38f2379e6be6d87171fcd400fc14c8934b3bce96e2f"

main() {
  dist="${FLOW_NODE_DIST:-https://nodejs.org/dist}"
  home="${FLOW_LOCAL_AGENT_HOME:-$HOME/Library/Application Support/FlowStudio}"
  own="$home/runtime/node"
  work="$(mktemp -d "${TMPDIR:-/tmp}/flow-local-agent.XXXXXX")"
  trap 'rm -rf "$work"' EXIT
  trap 'exit 130' INT TERM

  # What was asked, and the server named: the agent is fetched from there when it isn't beside this file.
  what=""; server=""; prev=""
  for arg in "$@"; do
    [ -z "$what" ] && case "$arg" in install|uninstall) what="$arg" ;; *) what="run" ;; esac
    [ "$prev" = "--server" ] && server="${arg%/}"
    prev="$arg"
  done
  beside=""
  case "$0" in *flow_local_agent_setup.sh) [ -f "$0" ] && beside="$(cd "$(dirname "$0")" && pwd)" ;; esac

  if [ "$what" = "uninstall" ]; then
    # Taken away with whatever it was installed with; the agent's own Node.js goes last.
    if [ -f "$home/flow_local_agent.js" ] && find_node quiet; then "$node" "$home/flow_local_agent.js" "$@" || true
    elif [ -f "$home/flow_local_agent.py" ] && real_python; then python3 "$home/flow_local_agent.py" "$@" || true
    else echo "설치된 로컬 에이전트를 찾지 못했습니다: $home"; fi
    rm -rf "$home/runtime"
    rmdir "$home" 2>/dev/null || true
    return 0
  fi

  kind="js"
  if ! find_node; then
    if real_python; then
      kind="py"
      echo "Node.js를 받지 못해 이 컴퓨터의 파이썬으로 실행합니다."
    else
      echo "Node.js를 찾지도 받지도 못했습니다. https://nodejs.org 에서 Node.js 18 이상을 설치한 뒤 다시 실행해 주세요." >&2
      return 1
    fi
  fi
  agent="$work/flow_local_agent.$kind"
  if [ -n "$beside" ] && [ -f "$beside/flow_local_agent.$kind" ]; then
    cp "$beside/flow_local_agent.$kind" "$agent"
  elif [ -n "$server" ]; then
    curl -fsSL "$server/flow_local_agent.$kind" -o "$agent" || { echo "$server 에서 로컬 에이전트를 받지 못했습니다." >&2; return 1; }
  else
    echo "--server <Flow Studio 주소> 가 필요합니다." >&2
    return 1
  fi
  ready_cli || true
  if [ "$kind" = "js" ]; then "$node" "$agent" "$@"; else python3 "$agent" "$@"; fi
}

# Sets `claude`: where Claude Code is on this computer (as the agent looks for it).
find_claude() {
  if [ -n "${FLOW_CLAUDE_CLI:-}" ] && [ -x "$FLOW_CLAUDE_CLI" ]; then claude="$FLOW_CLAUDE_CLI"; return 0; fi
  if command -v claude >/dev/null 2>&1; then claude="$(command -v claude)"; return 0; fi
  if [ -x "$HOME/.local/bin/claude" ]; then claude="$HOME/.local/bin/claude"; return 0; fi
  return 1
}

# Whether Claude Code is signed in: 0 yes, 1 no, 2 could not be told (an older Claude Code, or
# one that did not answer in 20 seconds).
signed_in() {
  "$claude" auth status </dev/null >"$work/auth.txt" 2>/dev/null &
  pid=$!; n=0
  while kill -0 "$pid" 2>/dev/null; do
    n=$((n + 1))
    if [ "$n" -gt 20 ]; then kill "$pid" 2>/dev/null || true; return 2; fi
    sleep 1
  done
  ended=0; wait "$pid" || ended=$?
  if grep -q '"loggedIn": *false' "$work/auth.txt"; then return 1; fi
  if [ "$ended" = 0 ] && grep -q '"loggedIn": *true' "$work/auth.txt"; then return 0; fi
  return 2
}

# The program that answers, made ready before the agent starts: a computer with neither Claude
# Code nor Gemini CLI gets Claude Code (the Claude desktop app is not it), and a Claude Code
# that is not signed in is signed in here, in the browser. Nothing of this stops the setup: what
# could not be done is said, with the command to do it by hand.
ready_cli() {
  [ -z "${FLOW_LOCAL_AGENT_NO_CLAUDE:-}" ] || return 0
  from="${FLOW_CLAUDE_INSTALL:-https://claude.ai/install.sh}"
  by_hand="  curl -fsSL $from | bash"
  if ! find_claude; then
    # Gemini CLI answers on a computer that has it.
    if command -v gemini >/dev/null 2>&1; then return 0; fi
    echo "이 컴퓨터에 Claude Code(claude 프로그램)가 없어 설치합니다. Claude 데스크톱 앱과는 다른 프로그램입니다."
    echo "Anthropic의 공식 설치 프로그램을 받습니다: $from"
    if ! curl -fsSL "$from" -o "$work/claude-install.sh" || ! bash "$work/claude-install.sh" </dev/null || ! find_claude; then
      echo "Claude Code를 설치하지 못했습니다. 로컬 에이전트는 그대로 설치합니다. 나중에 터미널에서 직접 설치해 주세요:" >&2
      echo "$by_hand" >&2
      return 0
    fi
    echo "Claude Code를 설치했습니다: $claude"
  fi
  state=0; signed_in || state=$?
  [ "$state" = 0 ] && return 0
  if [ "$state" = 2 ]; then
    echo "Claude Code에 로그인되어 있는지 확인하지 못했습니다. 답이 나오지 않으면 터미널에서 claude 를 한 번 열어 로그인해 주세요."
    return 0
  fi
  # Signing in asks in the browser and waits here: it needs the terminal, which a script
  # read from a pipe (curl ... | sh) does not have on its input.
  if ( : </dev/tty ) 2>/dev/null; then
    echo "Claude Code에 로그인합니다. 브라우저가 열리면 구독이 있는 Claude 계정으로 로그인해 주세요."
    if "$claude" auth login </dev/tty; then echo "로그인했습니다."; return 0; fi
  fi
  echo "Claude Code 로그인을 마치지 못했습니다. 로컬 에이전트는 그대로 설치합니다. 터미널에서 아래를 실행해 로그인해 주세요:" >&2
  echo "  \"$claude\" auth login" >&2
}

# 18 or later, and it runs.
good_node() { "$1" -e 'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)' >/dev/null 2>&1; }

# A python3 that is really there: on a Mac without the developer tools, /usr/bin/python3 only
# opens a window offering to install them.
real_python() {
  p="$(command -v python3 2>/dev/null)" || return 1
  [ "$p" != "/usr/bin/python3" ] || xcode-select -p >/dev/null 2>&1
}

# Sets `node`: this computer's, else the agent's own, fetched if it isn't there yet.
find_node() {
  if [ -z "${FLOW_LOCAL_AGENT_OWN_NODE:-}" ] && command -v node >/dev/null 2>&1 && good_node node; then node="$(command -v node)"; return 0; fi
  if [ -x "$own" ] && good_node "$own"; then node="$own"; return 0; fi
  [ "${1:-}" = "quiet" ] && return 1
  [ "$(uname -s)" = "Darwin" ] || { echo "이 컴퓨터에서는 Node.js를 대신 받아 드리지 못합니다(macOS만)." >&2; return 1; }
  case "$(uname -m)" in arm64) arch="arm64"; sum="$NODE_SUM_arm64" ;; x86_64) arch="x64"; sum="$NODE_SUM_x64" ;; *) echo "알 수 없는 프로세서입니다: $(uname -m)" >&2; return 1 ;; esac
  name="node-$NODE_VERSION-darwin-$arch"
  echo "이 컴퓨터에 Node.js가 없어 로컬 에이전트 전용으로 받습니다 ($NODE_VERSION, 약 56MB)…"
  curl -fL --retry 2 --progress-bar "$dist/$NODE_VERSION/$name.tar.gz" -o "$work/node.tar.gz" || { echo "Node.js를 받지 못했습니다: $dist" >&2; return 1; }
  got="$(shasum -a 256 "$work/node.tar.gz" | cut -d' ' -f1)"
  [ "$got" = "$sum" ] || { echo "받은 Node.js가 공식 배포본과 다릅니다(체크섬 불일치). 쓰지 않고 버렸습니다." >&2; return 1; }
  tar -xzf "$work/node.tar.gz" -C "$work" "$name/bin/node" || return 1
  mkdir -p "$home/runtime"
  mv -f "$work/$name/bin/node" "$own"
  chmod 755 "$own"
  good_node "$own" || { echo "받은 Node.js가 이 컴퓨터에서 실행되지 않습니다." >&2; rm -f "$own"; return 1; }
  echo "받았습니다: $own"
  node="$own"
}

main "$@"
