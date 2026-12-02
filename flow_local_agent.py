#!/usr/bin/env python3
"""Flow Studio local agent: a small MCP server on your own computer that answers a Flow Studio
project's questions with the Claude Code or Gemini CLI you are signed in to here, on your own
subscription.

    python3 flow_local_agent.py --server https://flow-studio.example.com --token <personal token>

The Flow Studio page in your browser hands a question to this server (http://127.0.0.1:47880/mcp).
It runs `claude` or `gemini` once for the question, with none of your own setup of that program
and none of its built-in tools: the only tools it has are that project's, reached at the Flow
Studio server with your personal token, as you. The answer goes back to the page.

With `--folder <a folder>` (as many as you like) it also lets that program read the text files
in those folders of this computer, so that your own files can be part of an answer. Reading
only, text files only, never a hidden file or one named like a secret; the page itself cannot
reach your files, only the program started here for your question can.

What it will not do: listen on anything but this computer (127.0.0.1), answer a page of any site
but the Flow Studio server it was started with, or reach any server but that one.
Python 3.9 or later, nothing to install. Stop it with Ctrl+C.

To keep it on this computer and have it start whenever you sign in (macOS), put `install`
first; `uninstall` takes it away again, with the token it kept:

    python3 flow_local_agent.py install --server https://flow-studio.example.com --token <personal token>
    python3 flow_local_agent.py uninstall
"""

import argparse
import base64
import html
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zipfile
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

try:
    import fcntl
except ImportError:  # not on this system: one at a time within this program only
    fcntl = None

PROTOCOL = "2025-03-26"
PORT = 47880
TIMEOUT_SECONDS = 600
MAX_BODY = 2 * 1024 * 1024
MAX_QUESTION, MAX_HISTORY, MAX_PROMPT = 20_000, 60_000, 400_000
PLAIN_SYSTEM = "You answer exactly what is asked, in the form asked for."
AGENTS = {"claude": "Claude Code", "gemini": "Gemini CLI"}
SYSTEM = (
    "You answer questions for one Flow Studio project, with that project's tools (the `flow` MCP "
    "server). Before the first answer call its `guide` tool and follow what it returns: the "
    "project's instructions, policy and terms. Answer from what the tools return, not from memory, "
    "and say so when they return nothing. Answer in the language of the question."
)
# What the Gemini CLI prints when it is about to sleep before trying again, and the longest such
# sleep that is waited out (a longer one is a quota that is used up).
GEMINI_WAITING = re.compile(r"Attempt \d+ failed: (.*?)\.* Retrying after (\d+)ms")
GEMINI_LONGEST_WAIT_MS = 60_000
TOOLS = [
    {
        "name": "status",
        "description": "Which of Claude Code and Gemini CLI are installed here, and (with a project) whether the Flow Studio server takes this computer's token for it.",
        "inputSchema": {"type": "object", "properties": {"project": {"type": "string"}}},
    },
    {
        "name": "ask",
        "description": "Answers one question for a Flow Studio project with this computer's Claude Code or Gemini CLI, using that project's tools.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project": {"type": "string", "description": "The project's id"},
                "question": {"type": "string"},
                "history": {"type": "array", "items": {"type": "string"}, "description": "Earlier turns, oldest first"},
                "agent": {"type": "string", "enum": list(AGENTS), "description": "Which program answers; claude when left out"},
                "model": {"type": "string", "description": "A model name of that program; empty for its default"},
            },
            "required": ["project", "question"],
        },
    },
    {
        "name": "complete",
        "description": "Answers one prompt with this computer's Claude Code or Gemini CLI, with no tools at all: what Flow Studio asks a model while it reviews a text for you.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "prompt": {"type": "string"},
                "system": {"type": "string"},
                "agent": {"type": "string", "enum": list(AGENTS)},
                "model": {"type": "string"},
            },
            "required": ["prompt"],
        },
    },
]


class Refused(Exception):
    pass


# One run of a program at a time, on this computer: started together, two runs can both trade
# the same sign-in token for a new one, and the second is left signed out. The lock is on a
# file, so that a Flow Studio server on this same computer waits its turn too.
LONGEST_WAIT = 180.0
LISTENING = {"port": PORT}
_turns = {agent: threading.Lock() for agent in ("claude", "gemini")}


@contextmanager
def one_at_a_time(agent: str):
    start = time.monotonic()
    held = _turns[agent].acquire(timeout=LONGEST_WAIT)
    fd = None
    try:
        if fcntl is not None:
            try:
                fd = os.open(f"/tmp/flow-studio-{agent}-cli-{os.getuid()}.lock", os.O_CREAT | os.O_RDWR, 0o600)  # noqa: S108 - a lock, nothing is read from it
            except OSError:
                fd = None
            while fd is not None:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except OSError:
                    if time.monotonic() - start > LONGEST_WAIT:
                        os.close(fd)
                        fd = None
                        break
                    time.sleep(0.2)
        yield
    finally:
        if fd is not None:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)
        if held:
            _turns[agent].release()


# ---- folders of this computer the person connected (--folder), read by the program this starts
# Only the program started for a question reaches these tools (an address with a key made for
# that one run, and never a page in a browser). Only text files inside the folders named, never
# a hidden file or one whose name says it holds a secret; nothing is written, moved or deleted.
FOLDERS: dict = {}  # shown name → the folder
LOCAL_KEYS: dict = {}  # a run's key → the project it answers for: {"address", "token"}
TEXT_ENDINGS = {".txt", ".md", ".csv", ".tsv", ".json", ".jsonl", ".html", ".htm", ".xml", ".yaml", ".yml", ".log", ".rst", ".py", ".js", ".ts", ".sql"}
SECRET_NAME = re.compile(r"(^|[._-])(env|secrets?|credentials?|passwords?|tokens?|keys?)([._-]|$)|\.(pem|key|p12|pfx|keystore)$|^id_(rsa|dsa|ecdsa|ed25519)", re.IGNORECASE)
SKIP_FOLDERS = {"node_modules", "__pycache__", "venv", "target", "dist", "build"}
MAX_FILE_BYTES, MAX_READ_CHARS, MAX_LISTED, MAX_HITS, MAX_SCANNED = 2 * 1024 * 1024, 60_000, 300, 60, 3000
DOC_ENDINGS = {".docx", ".xlsx", ".pdf"}  # read as text: Word and Excel anywhere, PDF on macOS
MAX_DOC_BYTES = 20 * 1024 * 1024
PDF_TEXT = "ObjC.import('Quartz'); function run(argv){ const d = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0])); return d.isNil() ? '' : (ObjC.unwrap(d.string) || ''); }"
_texts: dict = {}  # (file, when it was changed) → its text


def _plain(xml: str) -> str:
    return html.unescape(re.sub(r"<[^>]+>", "", xml))


def text_of(path: Path) -> str:
    """A file's text: as it is for a text file; the paragraphs of a Word file; the rows of an
    Excel file's sheets, cells apart by tabs; a PDF's text (macOS). Kept until the file changes."""
    ending = path.suffix.lower()
    if ending not in DOC_ENDINGS:
        return path.read_text(encoding="utf-8", errors="replace")
    key = (str(path), path.stat().st_mtime)
    if key in _texts:
        return _texts[key]
    if ending == ".pdf":
        if sys.platform != "darwin":
            raise Refused("PDF는 지금 macOS에서만 읽습니다.")
        done = subprocess.run(["/usr/bin/osascript", "-l", "JavaScript", "-e", PDF_TEXT, str(path)], capture_output=True, text=True, timeout=60, check=False)  # noqa: S603
        text = done.stdout
    else:
        try:
            with zipfile.ZipFile(path) as z:
                names = z.namelist()
                if ending == ".docx":
                    body = z.read("word/document.xml").decode("utf-8", "replace")
                    text = "\n".join(_plain("".join(re.findall(r"<w:t[^>]*>.*?</w:t>|<w:tab/>", p, re.S)).replace("<w:tab/>", "\t")) for p in re.findall(r"<w:p[ >].*?</w:p>", body, re.S))
                else:
                    shared = [_plain("".join(re.findall(r"<t[^>]*>.*?</t>", si, re.S))) for si in re.findall(r"<si>(.*?)</si>", z.read("xl/sharedStrings.xml").decode("utf-8", "replace"), re.S)] if "xl/sharedStrings.xml" in names else []
                    sheets = sorted((n for n in names if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", n)), key=lambda n: int(re.search(r"\d+", n.rsplit("/", 1)[1]).group()))
                    parts = []
                    for n, name in enumerate(sheets, 1):
                        rows = []
                        for row in re.findall(r"<row[^>]*>(.*?)</row>", z.read(name).decode("utf-8", "replace"), re.S):
                            cells = []
                            for attrs, inner in re.findall(r"<c\b([^>]*?)(?:/>|>(.*?)</c>)", row, re.S):
                                v = re.search(r"<v>(.*?)</v>", inner or "", re.S)
                                if 't="s"' in attrs and v and v.group(1).isdigit() and int(v.group(1)) < len(shared):
                                    cells.append(shared[int(v.group(1))])
                                else:
                                    cells.append(_plain(v.group(1)) if v else _plain(inner or ""))
                            rows.append("\t".join(cells))
                        parts.append(f"[시트 {n}]\n" + "\n".join(rows))
                    text = "\n\n".join(parts)
        except (zipfile.BadZipFile, KeyError) as e:
            raise Refused(f"이 파일을 읽지 못했습니다: {e}") from None
    if len(_texts) > 200:
        _texts.clear()
    _texts[key] = text
    return text
LOCAL_NOTE = (
    " You also have the `local` tools: they read text files in folders of the person's own computer "
    "that the person connected. Use them when the question is about their own files; say which "
    "file an answer came from. They read only: nothing on the computer can be changed. One of "
    "them, local_file_add, sends a file to this project's shared knowledge: use it only when the "
    "person asked for that very file to be added, and say what the server answered."
)
LOCAL_TOOLS = [
    {"name": "local_files_list", "description": "Lists the files (text, Word, Excel, PDF) in the folders this person connected from their own computer (optionally one folder, or names containing some text): each with its path to read it by, its size and when it was changed.", "inputSchema": {"type": "object", "properties": {"folder": {"type": "string", "description": "One connected folder's name; empty for all"}, "name_has": {"type": "string"}}}},
    {"name": "local_file_read", "description": "Reads one file of a connected folder as text (a Word file's paragraphs, an Excel file's rows, a PDF's text) by the path local_files_list gave. A long file comes in parts: ask again with the offset it names.", "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}, "offset": {"type": "integer"}}, "required": ["path"]}},
    {"name": "local_files_search", "description": "Finds the lines containing some text in the connected folders' text files: path, line number and the line.", "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}, "folder": {"type": "string"}}, "required": ["text"]}},
    {"name": "local_file_add", "description": "Hands one file of a connected folder to this project's shared knowledge, as the file it is (PDF, Word, Excel, HTML, Markdown, CSV, text …), by the path local_files_list gave. The file is sent to the Flow Studio server and read, prepared and embedded there like any document of the project; one of the same name is written over. Everyone who asks this project is then answered from it, so call it only when the person asked for this very file to be added: never to answer a question, never for a whole folder they did not name file by file. It needs a role that may edit the project. The server may turn a file back with the ways it can be kept (`as`): tell the person those and call again with the one they choose.", "inputSchema": {"type": "object", "properties": {"path": {"type": "string"}, "as": {"type": "string", "description": "Only after the server asked: the way to keep the file that the person chose."}}, "required": ["path"]}},
]


def readable(path: Path) -> bool:
    return path.suffix.lower() in (TEXT_ENDINGS | DOC_ENDINGS) and not path.name.startswith(".") and not SECRET_NAME.search(path.name)


def walk(only: str = ""):
    """(shown path, file) of every readable file, a connected folder at a time."""
    for name, root in FOLDERS.items():
        if only and only != name:
            continue
        for here, folders, files in os.walk(root):
            folders[:] = sorted(d for d in folders if not d.startswith(".") and d not in SKIP_FOLDERS)
            for f in sorted(files):
                path = Path(here) / f
                if readable(path) and not path.is_symlink():
                    yield f"{name}/{path.relative_to(root).as_posix()}", path


def local_file(shown: str) -> Path:
    """The file a shown path names, when it is a readable file inside a connected folder."""
    name, _, rest = str(shown or "").partition("/")
    root = FOLDERS.get(name)
    if root is None or not rest:
        raise Refused("연결한 폴더의 파일이 아닙니다. local_files_list가 알려준 path를 써 주세요.")
    path = (root / rest).resolve()
    if root not in path.parents or not path.is_file() or not readable(path) or any(p.startswith(".") or p in SKIP_FOLDERS for p in path.relative_to(root).parts[:-1]):
        raise Refused("읽을 수 없는 파일입니다 (연결한 폴더 밖이거나, 글 파일이 아니거나, 숨김·비밀 파일입니다).")
    if path.stat().st_size > (MAX_DOC_BYTES if path.suffix.lower() in DOC_ENDINGS else MAX_FILE_BYTES):
        raise Refused("파일이 너무 큽니다 (글 파일은 2MB, Word·Excel·PDF는 20MB까지 읽습니다).")
    return path


def local_call(name: str, args: dict) -> str:
    if name == "local_files_list":
        has, out = str(args.get("name_has") or "").lower(), []
        for shown, path in walk(str(args.get("folder") or "")):
            if has in shown.lower():
                st = path.stat()
                out.append({"path": shown, "bytes": st.st_size, "changed": time.strftime("%Y-%m-%d", time.localtime(st.st_mtime))})
                if len(out) >= MAX_LISTED:
                    break
        return json.dumps({"folders": sorted(FOLDERS), "files": out, "more": len(out) >= MAX_LISTED}, ensure_ascii=False)
    if name == "local_file_read":
        path = local_file(args.get("path"))
        text = text_of(path)
        at = max(0, int(args.get("offset") or 0))
        part = text[at : at + MAX_READ_CHARS]
        more = f"\n\n[이어지는 글이 있습니다. offset {at + len(part)}으로 다시 읽으세요. 전체 {len(text)}자]" if at + len(part) < len(text) else ""
        return part + more
    if name == "local_files_search":
        want = str(args.get("text") or "").strip().lower()
        if len(want) < 2:
            raise Refused("찾을 글을 두 글자 이상 적어 주세요.")
        hits, scanned = [], 0
        for shown, path in walk(str(args.get("folder") or "")):
            scanned += 1
            if scanned > MAX_SCANNED or len(hits) >= MAX_HITS:
                break
            try:
                if path.stat().st_size > (MAX_DOC_BYTES if path.suffix.lower() in DOC_ENDINGS else MAX_FILE_BYTES):
                    continue
                for n, line in enumerate(text_of(path).splitlines(), 1):
                    if want in line.lower():
                        hits.append({"path": shown, "line": n, "text": line.strip()[:240]})
                        if len(hits) >= MAX_HITS:
                            break
            except (OSError, Refused, subprocess.TimeoutExpired):
                continue
        return json.dumps({"hits": hits, "more": len(hits) >= MAX_HITS or scanned > MAX_SCANNED}, ensure_ascii=False)
    raise Refused(f"No tool named {name}")


def local_add(args: dict, run: dict) -> str:
    """Hands one file of a connected folder to the project the run answers for (`run`: its
    address at the Flow Studio server and the person's token), through that project's own
    knowledge_add: the server decides whether this person may, and what kinds and sizes it takes."""
    if not run or not run.get("address"):
        raise Refused("어느 프로젝트에 넣을지 알 수 없습니다.")
    path = local_file(args.get("path"))
    kept = str(args.get("as") or "").strip()
    arguments = {"name": path.name, "content_base64": base64.b64encode(path.read_bytes()).decode("ascii"), **({"as": kept} if kept else {})}
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "knowledge_add", "arguments": arguments}}).encode()
    request = urllib.request.Request(run["address"], data=body, method="POST", headers={"Content-Type": "application/json", "Authorization": f"Bearer {run['token']}"})
    try:
        with urllib.request.urlopen(request, timeout=300) as r:  # noqa: S310 - the server this was started with
            status, got = r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        raise Refused(f"Flow Studio 서버가 파일을 받지 않았습니다 ({e.code}).") from None
    except (OSError, ValueError) as e:
        raise Refused(f"Flow Studio 서버에 파일을 보내지 못했습니다: {e}") from None
    result = got.get("result") if isinstance(got, dict) else None
    if status != 200 or not isinstance(result, dict):
        raise Refused(f"Flow Studio 서버가 파일을 받지 않았습니다 ({status}).")
    content = result.get("content") if isinstance(result.get("content"), list) else []
    text = "\n".join(c["text"] for c in content if isinstance(c, dict) and isinstance(c.get("text"), str) and c["text"])
    if result.get("isError"):
        raise Refused(text or "Flow Studio 서버가 파일을 받지 않았습니다.")
    print(f"  {time.strftime('%H:%M:%S')} 파일을 프로젝트 지식에 넘김 · {path.name}", flush=True)
    return text or f"Added {path.name}."


def local_rpc(request: dict, run: dict = None) -> dict:  # run: the project the caller's key answers for
    method, params = request.get("method"), request.get("params") if isinstance(request.get("params"), dict) else {}
    if method == "initialize":
        return {"result": {"protocolVersion": PROTOCOL, "capabilities": {"tools": {"listChanged": False}}, "serverInfo": {"name": "flow-studio-local-files", "version": "1"}}}
    if method == "ping":
        return {"result": {}}
    if method == "tools/list":
        return {"result": {"tools": LOCAL_TOOLS}}
    if method != "tools/call":
        return {"error": {"code": -32601, "message": f"Unknown method {method}"}}
    name, args = str(params.get("name") or ""), params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
    try:
        text = local_add(args, run or {}) if name == "local_file_add" else local_call(name, args)
    except (Refused, OSError, ValueError) as e:
        return {"result": {"content": [{"type": "text", "text": f"Error: {e}"}], "isError": True}}
    return {"result": {"content": [{"type": "text", "text": text}], "isError": False}}


def program(agent: str) -> str:
    """Where the program is: FLOW_CLAUDE_CLI / FLOW_GEMINI_CLI, the PATH, or its usual folder."""
    usual = [str(Path.home() / ".local/bin/claude")] if agent == "claude" else []
    for candidate in (os.environ.get(f"FLOW_{agent.upper()}_CLI"), shutil.which(agent), *usual):
        if candidate and Path(candidate).is_file():
            return candidate
    raise Refused(f"이 컴퓨터에 {AGENTS[agent]}가 없습니다(`{agent}` 프로그램을 찾지 못했습니다). 설치하고 터미널에서 한 번 로그인해 주세요.")


def version(agent: str) -> str:
    try:
        done = subprocess.run([program(agent), "--version"], capture_output=True, text=True, timeout=30, env=clean_env(), check=False)  # noqa: S603
    except (Refused, OSError, subprocess.TimeoutExpired):
        return ""
    return (done.stdout.strip().splitlines() or [""])[-1]


def clean_env() -> dict:
    """This process's environment without another Claude Code session's own variables."""
    env = dict(os.environ)
    for key in list(env):
        if key == "CLAUDECODE" or (key.startswith("CLAUDE_CODE_") and not key.startswith("CLAUDE_CODE_USE_")):
            env.pop(key)
    return env


def project_address(server: str, project: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", project or ""):
        raise Refused("프로젝트 id가 올바르지 않습니다.")
    return f"{server}/mcp/{project}"


def server_takes_token(server: str, token: str, project: str) -> str:
    """'' when the server answers this token for the project; otherwise why not."""
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": PROTOCOL, "capabilities": {}, "clientInfo": {"name": "flow-local-agent", "version": "1"}}}).encode()
    request = urllib.request.Request(project_address(server, project), data=body, method="POST", headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(request, timeout=15) as r:  # noqa: S310 - the server this was started with
            return "" if r.status == 200 else f"서버가 {r.status}로 답했습니다."
    except urllib.error.HTTPError as e:
        return {401: "토큰이 틀렸거나 끝났습니다. Flow Studio에서 새로 만들어 다시 실행해 주세요.", 404: "그런 프로젝트가 없거나, 물을 수 있는 역할이 없습니다."}.get(e.code, f"서버가 {e.code}로 답했습니다.")
    except OSError as e:
        return f"서버에 닿지 못했습니다: {e}"


def parsed(out: str) -> dict:
    """The JSON object a program printed as its answer; {} when it printed none."""
    try:
        got = json.loads(out[out.find("{") :]) if "{" in out else None
    except ValueError:
        got = None
    return got if isinstance(got, dict) else {}


def run_claude(folder: Path, address: str, token: str, prompt: str, model: str, system: str = SYSTEM, local: str = "") -> tuple:
    """`address` empty: no tools at all, only the prompt answered. `local`: the address of this
    computer's connected folders for this one run."""
    command = [program("claude"), "-p", "--output-format", "json", "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence", "--system-prompt", system or PLAIN_SYSTEM]
    if address:
        # The token goes in a file only this account can read, not on the command line.
        config = folder / "mcp.json"
        config.touch(mode=0o600)
        servers = {"flow": {"type": "http", "url": address, "headers": {"Authorization": f"Bearer {token}"}}, **({"local": {"type": "http", "url": local}} if local else {})}
        config.write_text(json.dumps({"mcpServers": servers}), encoding="utf-8")
        command += ["--mcp-config", str(config), "--allowedTools", *[f"mcp__{name}__*" for name in servers]]
    if model:
        command += ["--model", model]
    try:
        done = subprocess.run(command, input=prompt, capture_output=True, text=True, timeout=TIMEOUT_SECONDS, env=clean_env(), cwd=folder, check=False)  # noqa: S603 - a fixed program with our own arguments; the question goes in on stdin
    except subprocess.TimeoutExpired:
        raise Refused(f"Claude Code가 {TIMEOUT_SECONDS // 60}분 안에 답하지 않았습니다.") from None
    reply = parsed(done.stdout)
    text = str(reply.get("result") or "")
    said = (text or done.stderr or done.stdout).strip()
    wrong = not reply or done.returncode != 0 or reply.get("is_error") is True
    if wrong and any(w in said.lower() for w in ("not logged in", "/login", "invalid api key", "authentication")):
        raise Refused("이 컴퓨터의 Claude Code가 로그인돼 있지 않습니다. 터미널에서 `claude auth login`을 실행한 뒤 다시 물어 주세요.")
    if wrong or not text.strip():
        raise Refused(f"Claude Code가 답하지 못했습니다: {said[-400:] or done.returncode}")
    used = reply.get("modelUsage") if isinstance(reply.get("modelUsage"), dict) else {}
    return text, sorted(used, key=lambda name: -int((used[name] or {}).get("outputTokens") or 0))


def stop(p: subprocess.Popen) -> None:
    """Ends the program and what it started (the Gemini CLI runs itself again as a child)."""
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(p.pid, sig)
        except (ProcessLookupError, PermissionError):
            return
        try:
            p.wait(timeout=3)
            return
        except subprocess.TimeoutExpired:
            continue


def run_gemini(folder: Path, address: str, token: str, prompt: str, model: str, system: str = SYSTEM, local: str = "") -> tuple:
    # A folder made for this call: its own settings name the one MCP server, a policy file lets
    # only that server's tools run, and our instructions stand in place of the CLI's own.
    cwd = folder / "cwd"
    (cwd / ".gemini").mkdir(parents=True)
    settings = cwd / ".gemini" / "settings.json"
    settings.touch(mode=0o600)
    servers = {"mcpServers": {"flow": {"httpUrl": address, "headers": {"Authorization": f"Bearer {token}"}, "trust": True}, **({"local": {"httpUrl": local, "trust": True}} if local else {})}} if address else {}
    settings.write_text(json.dumps({"context": {"fileName": "FLOW_STUDIO_NO_CONTEXT.md"}, **servers}), encoding="utf-8")
    # With no project tools, one harmless built-in stays allowed: the CLI can't send a request with no tool at all.
    allowed = 'toolName = "*"\nmcpName = "flow"' if address else 'toolName = "update_topic"'
    more = '\n[[rule]]\ntoolName = "*"\nmcpName = "local"\ndecision = "allow"\npriority = 200\n' if address and local else ""
    (folder / "policy.toml").write_text(f'[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 100\ndenyMessage = "Only this project\'s tools can be used here."\n\n[[rule]]\n{allowed}\ndecision = "allow"\npriority = 200\n' + more, encoding="utf-8")
    (folder / "system.md").write_text(system or PLAIN_SYSTEM, encoding="utf-8")
    command = [program("gemini"), "-o", "json", "--allowed-mcp-server-names", "flow", *(["--allowed-mcp-server-names", "local"] if address and local else []), "-e", "none", "--policy", str(folder / "policy.toml")]
    if model:
        command += ["-m", model]
    env = {**os.environ, "GEMINI_SYSTEM_MD": str(folder / "system.md"), "GEMINI_CLI_TRUST_WORKSPACE": "true"}
    p = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, cwd=cwd, start_new_session=True)  # noqa: S603 - a fixed program with our own arguments; the question goes in on stdin
    out, err, waits = [], [], []

    def feed() -> None:
        try:
            p.stdin.write(prompt)
            p.stdin.close()
        except OSError:
            pass  # it ended before reading everything

    def read_err() -> None:
        for line in p.stderr:
            err.append(line)
            said = GEMINI_WAITING.search(line)
            if said and int(said.group(2)) > GEMINI_LONGEST_WAIT_MS:
                waits.append(said.group(1).strip())

    threads = [threading.Thread(target=f, daemon=True) for f in (feed, lambda: out.extend(p.stdout), read_err)]
    for t in threads:
        t.start()
    end = time.monotonic() + TIMEOUT_SECONDS
    try:
        while p.poll() is None:
            if waits:
                raise Refused(f"Gemini CLI의 사용 한도가 지금은 남아 있지 않습니다: {waits[0][:200]}")
            if time.monotonic() > end:
                raise Refused(f"Gemini CLI가 {TIMEOUT_SECONDS // 60}분 안에 답하지 않았습니다.")
            time.sleep(0.1)
    finally:
        if p.poll() is None:
            stop(p)
    for t in threads:
        t.join(timeout=5)
    reply = parsed("".join(out))
    text = str(reply.get("response") or "")
    failed = str((reply.get("error") or {}).get("message") or "") if isinstance(reply.get("error"), dict) else ""
    said = (failed or text or "".join(err) or "".join(out)).strip()
    wrong = not reply or p.returncode != 0 or bool(failed)
    low = said.lower() if wrong else ""
    if "please set an auth method" in low or ("login" in low and "required" in low) or "unauthenticated" in low:
        raise Refused("이 컴퓨터의 Gemini CLI가 로그인돼 있지 않습니다. 터미널에서 `gemini`를 실행해 로그인한 뒤 다시 물어 주세요.")
    if "quota" in low or "resource_exhausted" in low:
        raise Refused(f"Gemini CLI의 사용 한도가 지금은 남아 있지 않습니다: {said[-300:]}")
    if model and "requested entity was not found" in low:
        raise Refused(f"이 계정의 Gemini CLI에는 '{model}'이라는 모델이 없습니다.")
    if wrong or not text.strip():
        raise Refused(f"Gemini CLI가 답하지 못했습니다: {said[-400:] or p.returncode}")
    stats = (reply.get("stats") or {}).get("models") if isinstance(reply.get("stats"), dict) else {}
    stats = stats if isinstance(stats, dict) else {}
    # The one that wrote the answer first; the small model that only routes the request after it.
    main = [n for n, m in stats.items() if not isinstance((m or {}).get("roles"), dict) or "main" in m["roles"]]
    return text, main + [n for n in stats if n not in main]


def ask(server: str, token: str, args: dict) -> dict:
    project, question = str(args.get("project") or ""), str(args.get("question") or "").strip()
    agent = str(args.get("agent") or "claude")
    if agent not in AGENTS:
        raise Refused("agent는 claude나 gemini입니다.")
    if not question:
        raise Refused("질문이 비어 있습니다.")
    if len(question) > MAX_QUESTION:
        raise Refused("질문이 너무 깁니다.")
    history = [str(x) for x in args.get("history") or [] if isinstance(x, str)]
    while history and sum(len(x) for x in history) > MAX_HISTORY:
        history.pop(0)
    prompt = ("[앞의 대화]\n" + "\n".join(history) + "\n\n[지금 질문]\n" + question) if history else question
    model = str(args.get("model") or "").strip()
    model = model if re.fullmatch(r"[A-Za-z0-9._\[\]-]{1,80}", model) else ""
    address, started = project_address(server, project), time.time()
    program(agent)
    key = secrets.token_urlsafe(24) if FOLDERS else ""
    local = f"http://127.0.0.1:{LISTENING['port']}/local/{key}" if key else ""
    if key:
        LOCAL_KEYS[key] = {"address": address, "token": token}
    try:
        with one_at_a_time(agent), tempfile.TemporaryDirectory(prefix="flow-local-") as folder:
            try:
                text, models = (run_claude if agent == "claude" else run_gemini)(Path(folder), address, token, prompt, model, SYSTEM + (LOCAL_NOTE if key else ""), local)
            except OSError as e:
                raise Refused(f"{AGENTS[agent]}를 실행하지 못했습니다: {e}") from None
    finally:
        LOCAL_KEYS.pop(key, None)
    return {"answer": text, "agent": agent, "models": models, "folders": sorted(FOLDERS), "secs": round(time.time() - started, 1)}


def complete(args: dict) -> dict:
    """One prompt answered with no tools: nothing of the Flow Studio server is reached."""
    agent, prompt = str(args.get("agent") or "claude"), str(args.get("prompt") or "")
    if agent not in AGENTS:
        raise Refused("agent는 claude나 gemini입니다.")
    if not prompt.strip() or len(prompt) > MAX_PROMPT:
        raise Refused("물을 글이 비었거나 너무 깁니다.")
    model = str(args.get("model") or "").strip()
    model = model if re.fullmatch(r"[A-Za-z0-9._\[\]-]{1,80}", model) else ""
    started = time.time()
    program(agent)
    with one_at_a_time(agent), tempfile.TemporaryDirectory(prefix="flow-local-") as folder:
        try:
            text, models = (run_claude if agent == "claude" else run_gemini)(Path(folder), "", "", prompt, model, str(args.get("system") or "")[:MAX_HISTORY])
        except OSError as e:
            raise Refused(f"{AGENTS[agent]}를 실행하지 못했습니다: {e}") from None
    return {"answer": text, "agent": agent, "models": models, "secs": round(time.time() - started, 1)}


def make_handler(server: str, token: str, port: int) -> type:
    origin = "{0.scheme}://{0.netloc}".format(urlsplit(server))
    hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}

    class Handler(BaseHTTPRequestHandler):
        server_version = "FlowLocalAgent/1"

        def log_message(self, fmt: str, *a: object) -> None:  # one quiet line a call is printed in `rpc`
            pass

        def allowed(self) -> bool:
            """Only this computer's own address, and from a browser only the Flow Studio page."""
            asked = self.headers.get("Origin")
            return self.headers.get("Host") in hosts and (asked is None or asked == origin)

        def cors(self) -> None:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "content-type, accept, mcp-protocol-version, mcp-session-id")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Access-Control-Max-Age", "600")

        def reply(self, status: int, body: object = None) -> None:
            data = b"" if body is None else json.dumps(body, ensure_ascii=False).encode()
            self.send_response(status)
            self.cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_OPTIONS(self) -> None:  # noqa: N802
            self.reply(204 if self.allowed() else 403)

        def do_GET(self) -> None:  # noqa: N802
            self.reply(405, {"error": "Send MCP requests to /mcp with POST."})

        def do_POST(self) -> None:  # noqa: N802
            if self.path.startswith("/local/"):
                # The connected folders: the program started for one question, by that run's key; never a page.
                key = self.path[len("/local/") :].strip("/")
                if self.headers.get("Origin") is not None or self.headers.get("Host") not in hosts or not key or key not in LOCAL_KEYS:
                    return self.reply(403, {"error": "Not for this caller."})
                try:
                    request = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length") or 0), MAX_BODY)) or b"null")
                except ValueError:
                    return self.reply(400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
                if not isinstance(request, dict) or request.get("id") is None:
                    return self.reply(202)
                return self.reply(200, {"jsonrpc": "2.0", "id": request["id"], **local_rpc(request, LOCAL_KEYS.get(key))})
            if not self.allowed():
                return self.reply(403, {"error": "This server answers only the Flow Studio page it was started for."})
            if self.path.rstrip("/") != "/mcp":
                return self.reply(404, {"error": "The MCP address is /mcp."})
            size = int(self.headers.get("Content-Length") or 0)
            if size > MAX_BODY:
                return self.reply(413, {"error": "Too large."})
            try:
                request = json.loads(self.rfile.read(size) or b"null")
            except ValueError:
                return self.reply(400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
            if not isinstance(request, dict):
                return self.reply(400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Send one request at a time."}})
            if request.get("id") is None:
                return self.reply(202)
            self.reply(200, {"jsonrpc": "2.0", "id": request["id"], **self.rpc(request)})

        def rpc(self, request: dict) -> dict:
            method, params = request.get("method"), request.get("params") if isinstance(request.get("params"), dict) else {}
            if method == "initialize":
                return {"result": {"protocolVersion": PROTOCOL, "capabilities": {"tools": {"listChanged": False}}, "serverInfo": {"name": "flow-studio-local-agent", "version": "1"}}}
            if method == "ping":
                return {"result": {}}
            if method == "tools/list":
                return {"result": {"tools": TOOLS}}
            if method != "tools/call":
                return {"error": {"code": -32601, "message": f"Unknown method {method}"}}
            name, args = params.get("name"), params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
            try:
                if name == "status":
                    out = {**{agent: version(agent) for agent in AGENTS}, "server": server, "folders": sorted(FOLDERS), **({"project": server_takes_token(server, token, str(args["project"]))} if args.get("project") else {})}
                elif name == "complete":
                    out = complete(args)
                    print(f"  {time.strftime('%H:%M:%S')} 검수 질문에 답함 · {AGENTS[out['agent']]} · {out['secs']}초 · {', '.join(out['models']) or '모델 이름 없음'}", flush=True)
                elif name == "ask":
                    out = ask(server, token, args)
                    print(f"  {time.strftime('%H:%M:%S')} 답함 · {AGENTS[out['agent']]} · {args.get('project')} · {out['secs']}초 · {', '.join(out['models']) or '모델 이름 없음'}", flush=True)
                else:
                    raise Refused(f"No tool named {name}")
            except Refused as e:
                return {"result": {"content": [{"type": "text", "text": str(e)}], "isError": True}}
            return {"result": {"content": [{"type": "text", "text": out.get("answer") or json.dumps(out, ensure_ascii=False)}], "structuredContent": out, "isError": False}}

    return Handler


# ---- kept on this computer and started when the person signs in to it (macOS)
# `install` copies this file into the person's own folder, writes what it was started with into
# a file only they can read (the token is not put on a command line), and registers it to be
# started at sign-in and kept running. `uninstall` takes all of that away again.
LABEL = "com.flowstudio.local-agent"
CARRIED = ("PATH", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE")


def home_folder() -> Path:
    given = os.environ.get("FLOW_LOCAL_AGENT_HOME")
    return Path(given).expanduser() if given else Path.home() / "Library" / "Application Support" / "FlowStudio"


def plist_file(label: str) -> Path:
    return Path.home() / "Library" / "LaunchAgents" / f"{label}.plist"


def launchctl(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["/bin/launchctl", *args], capture_output=True, text=True, timeout=30, check=False)  # noqa: S603


def install(a: argparse.Namespace, server: str, folders: list) -> None:
    if sys.platform != "darwin":
        sys.exit("자동 실행 등록은 지금 macOS에서만 됩니다. 다른 컴퓨터에서는 install 없이 실행해 주세요.")
    import plistlib

    home = home_folder()
    home.mkdir(parents=True, exist_ok=True)
    kept = home / "flow_local_agent.py"
    if Path(__file__).resolve() != kept.resolve():
        shutil.copyfile(__file__, kept)
    # The programs as they are found now, in the person's own shell: started at sign-in, this has no such PATH.
    programs = {}
    for agent in AGENTS:
        try:
            programs[agent] = program(agent)
        except Refused:
            pass
    config = home / "config.json"
    config.touch(mode=0o600)
    config.chmod(0o600)
    config.write_text(json.dumps({"server": server, "token": a.token.strip(), "port": a.port, "folders": [str(f) for f in folders], "programs": programs}, ensure_ascii=False, indent=1), encoding="utf-8")
    plist = plist_file(a.label)
    plist.parent.mkdir(parents=True, exist_ok=True)
    with plist.open("wb") as f:
        plistlib.dump({
            "Label": a.label,
            "ProgramArguments": [sys.executable, str(kept), "--config", str(config)],
            "RunAtLoad": True,
            "KeepAlive": True,
            "ThrottleInterval": 30,
            "EnvironmentVariables": {k: os.environ[k] for k in CARRIED if os.environ.get(k)},
            "StandardOutPath": str(home / "agent.log"),
            "StandardErrorPath": str(home / "agent.log"),
        }, f)  # fmt: skip
    target = f"gui/{os.getuid()}"
    launchctl("bootout", f"{target}/{a.label}")
    # An agent installed before is still being taken out for a moment after `bootout` returns,
    # and putting the new one in meanwhile fails ("Bootstrap failed: 5: Input/output error"):
    # tried again for some seconds.
    # So it is waited for until launchd no longer knows it (half a minute at most), and the
    # putting in is tried again for some seconds after that.
    for _ in range(60):
        if launchctl("print", f"{target}/{a.label}").returncode != 0:
            break
        time.sleep(0.5)
    for _ in range(20):
        done = launchctl("bootstrap", target, str(plist))
        if done.returncode == 0:
            break
        time.sleep(0.5)
    if done.returncode != 0:
        sys.exit(f"자동 실행을 등록하지 못했습니다: {(done.stderr or done.stdout).strip()[:300]}")
    print("설치했습니다. 이 컴퓨터에 로그인할 때마다 로컬 에이전트가 저절로 켜집니다.")
    print(f"  주소: http://127.0.0.1:{a.port}/mcp  ·  받는 곳: {server}")
    print(f"  답할 프로그램: {', '.join(AGENTS[k] for k in programs) or '없음 (Claude Code나 Gemini CLI를 설치하고 로그인한 뒤 다시 설치해 주세요)'}")
    print(f"  연결한 폴더: {', '.join(str(f) for f in folders) or '없음'}")
    print(f"  설정과 기록: {home}")
    print(f"  지우기: python3 '{kept}' uninstall")


def uninstall(a: argparse.Namespace) -> None:
    home, plist = home_folder(), plist_file(a.label)
    launchctl("bootout", f"gui/{os.getuid()}/{a.label}")
    if plist.is_file():
        plist.unlink()
    for name in ("config.json", "agent.log", "agent.pid", "flow_local_agent.py", "flow_local_agent.js"):
        f = home / name
        if f.is_file():
            f.unlink()
    try:
        home.rmdir()  # only when nothing else is in it
    except OSError:
        pass
    print("자동 실행 등록과 설정(토큰 포함), 받아 둔 파일을 지웠습니다.")


def main() -> None:
    p = argparse.ArgumentParser(description="Flow Studio local agent (an MCP server on this computer)")
    p.add_argument("action", nargs="?", choices=["run", "install", "uninstall"], default="run", help="run (the default): answer until stopped. install: keep it on this computer and start it at sign-in. uninstall: take that away.")
    p.add_argument("--server", default="", help="The Flow Studio address you open in the browser, e.g. https://flow-studio.example.com")
    p.add_argument("--token", default=os.environ.get("FLOW_STUDIO_TOKEN", ""), help="Your personal token (or set FLOW_STUDIO_TOKEN)")
    p.add_argument("--port", type=int, default=PORT)
    p.add_argument("--folder", action="append", default=[], help="A folder of this computer to connect (text files in it can be read to answer your questions); give it again for more")
    p.add_argument("--config", default="", help="A file holding what it is started with (written by install)")
    p.add_argument("--label", default=LABEL, help=argparse.SUPPRESS)
    a = p.parse_args()
    if a.action == "uninstall":
        return uninstall(a)
    if a.config:
        try:
            kept = json.loads(Path(a.config).read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            sys.exit(f"--config: 설정을 읽지 못했습니다: {e}")
        a.server, a.token, a.port, a.folder = str(kept.get("server") or ""), str(kept.get("token") or ""), int(kept.get("port") or PORT), list(kept.get("folders") or [])
        for agent, path in (kept.get("programs") or {}).items():
            os.environ.setdefault(f"FLOW_{agent.upper()}_CLI", str(path))
    folders = []
    for given in a.folder:
        root = Path(given).expanduser().resolve()
        if not root.is_dir():
            if a.config:  # a folder gone since it was installed is left out, not a reason to stop
                print(f"연결한 폴더가 지금은 없습니다: {given}")
                continue
            sys.exit(f"--folder: 폴더가 아닙니다: {given}")
        if root == Path.home().resolve() or root == Path(root.anchor):
            sys.exit(f"--folder: 홈 폴더 전체나 디스크 전체는 연결하지 않습니다. 쓸 폴더를 골라 주세요: {given}")
        folders.append(root)
    parts = urlsplit(a.server)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        sys.exit("--server: Flow Studio를 여는 주소를 적어 주세요 (예: https://flow-studio.example.com).")
    if not a.token.strip():
        sys.exit("--token: Flow Studio에서 만든 개인 토큰이 필요합니다.")
    server = f"{parts.scheme}://{parts.netloc}"
    if a.action == "install":
        return install(a, server, folders)
    for root in folders:
        name, n = root.name, 2
        while name in FOLDERS:
            name, n = f"{root.name}-{n}", n + 1
        FOLDERS[name] = root
    LISTENING["port"] = a.port
    found = 0
    for agent, name in AGENTS.items():
        try:
            print(f"{name}: {program(agent)}")
            found += 1
        except Refused:
            print(f"{name}: 없음")
    if not found:
        print("주의: Claude Code도 Gemini CLI도 찾지 못했습니다. 하나를 설치하고 로그인해야 답할 수 있습니다.")
    try:
        httpd = ThreadingHTTPServer(("127.0.0.1", a.port), make_handler(server, a.token.strip(), a.port))
    except OSError as e:
        sys.exit(f"127.0.0.1:{a.port}에서 기다릴 수 없습니다 (이미 켜져 있을 수 있습니다): {e}")
    print(f"Flow Studio 로컬 에이전트가 http://127.0.0.1:{a.port}/mcp 에서 기다립니다.")
    print(f"{server} 의 페이지에서 온 질문만 받습니다. 끝내려면 Ctrl+C.")
    if FOLDERS:
        print("연결한 폴더 (글 파일만 읽습니다. 숨김·비밀 파일은 읽지 않고, 아무것도 고치지 않습니다):")
        for name, root in FOLDERS.items():
            print(f"  {name}  ←  {root}")
        print("  이 폴더의 글은 내 Claude Code·Gemini CLI가 읽고, 답에 인용되어 Flow Studio 화면에 나올 수 있습니다.")
    else:
        print("연결한 폴더 없음. 내 컴퓨터의 파일로도 답하게 하려면 --folder <폴더>를 붙여 다시 켭니다.")
    sys.stdout.flush()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n끝냈습니다.")


if __name__ == "__main__":
    main()
