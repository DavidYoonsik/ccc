#!/usr/bin/env node
// Flow Studio local agent (Node): a small MCP server on your own computer that answers a Flow
// Studio project's questions with the Claude Code or Gemini CLI you are signed in to here, on
// your own subscription. The same thing as flow_local_agent.py, for a computer that has Node
// and no Python; macOS and Windows.
//
//   node flow_local_agent.js --server https://flow-studio.example.com --token <personal token>
//   node flow_local_agent.js install --server ... --token ... [--folder <a folder>]   (kept here, started at sign-in)
//   node flow_local_agent.js uninstall
//
// The Flow Studio page in your browser hands a question to this server (http://127.0.0.1:47880/mcp).
// It runs `claude` or `gemini` once for the question, with none of your own setup of that program
// and none of its built-in tools: the only tools it has are that project's, reached at the Flow
// Studio server with your personal token, as you. With --folder it also lets that program read
// the text files of those folders of this computer: reading only, never a hidden file or one
// named like a secret, and only the program started here for your question can reach them.
//
// What it will not do: listen on anything but this computer (127.0.0.1), answer a page of any
// site but the Flow Studio server it was started with, or reach any server but that one.
// Node 18 or later, nothing to install. Stop it with Ctrl+C.
"use strict";
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const PROTOCOL = "2025-03-26";
const PORT = 47880;
const WINDOWS = process.platform === "win32";
const TIMEOUT_MS = 600000;
const MAX_BODY = 2 * 1024 * 1024, MAX_QUESTION = 20000, MAX_HISTORY = 60000, MAX_PROMPT = 400000;
const AGENTS = { claude: "Claude Code", gemini: "Gemini CLI" };
const PLAIN_SYSTEM = "You answer exactly what is asked, in the form asked for.";
const SYSTEM = "You answer questions for one Flow Studio project, with that project's tools (the `flow` MCP server). Before the first answer call its `guide` tool and follow what it returns: the project's instructions, policy and terms. Answer from what the tools return, not from memory, and say so when they return nothing. Answer in the language of the question.";
const LOCAL_NOTE = " You also have the `local` tools: they read text files in folders of the person's own computer that the person connected. Use them when the question is about their own files; say which file an answer came from. They read only: nothing on the computer can be changed. One of them, local_file_add, sends a file to this project's shared knowledge: use it only when the person asked for that very file to be added, and say what the server answered.";
const GEMINI_WAITING = /Attempt \d+ failed: (.*?)\.* Retrying after (\d+)ms/;
const TOOLS = [
  { name: "status", description: "Which of Claude Code and Gemini CLI are installed here, and (with a project) whether the Flow Studio server takes this computer's token for it.", inputSchema: { type: "object", properties: { project: { type: "string" } } } },
  { name: "ask", description: "Answers one question for a Flow Studio project with this computer's Claude Code or Gemini CLI, using that project's tools.", inputSchema: { type: "object", properties: { project: { type: "string" }, question: { type: "string" }, history: { type: "array", items: { type: "string" } }, agent: { type: "string", enum: Object.keys(AGENTS) }, model: { type: "string" } }, required: ["project", "question"] } },
  { name: "complete", description: "Answers one prompt with this computer's Claude Code or Gemini CLI, with no tools at all: what Flow Studio asks a model while it reviews a text for you.", inputSchema: { type: "object", properties: { prompt: { type: "string" }, system: { type: "string" }, agent: { type: "string", enum: Object.keys(AGENTS) }, model: { type: "string" } }, required: ["prompt"] } },
];

class Refused extends Error {}
const now = () => new Date().toTimeString().slice(0, 8);

// ---- the two programs
// Where a program is: FLOW_CLAUDE_CLI / FLOW_GEMINI_CLI, the PATH, or its usual folder.
function program(agent) {
  const tried = [process.env[`FLOW_${agent.toUpperCase()}_CLI`]];
  const found = spawnSync(WINDOWS ? "where" : "which", [agent], { encoding: "utf8" });
  if (found.status === 0) tried.push(...found.stdout.split(/\r?\n/).map((x) => x.trim()).filter((x) => x && (!WINDOWS || /\.(exe|cmd|bat)$/i.test(x))));
  if (agent === "claude") tried.push(path.join(os.homedir(), ".local", "bin", WINDOWS ? "claude.exe" : "claude"));
  for (const c of tried) if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  throw new Refused(`이 컴퓨터에 ${AGENTS[agent]}가 없습니다(\`${agent}\` 프로그램을 찾지 못했습니다). 설치하고 터미널에서 한 번 로그인해 주세요.`);
}
// This process's environment without another Claude Code session's own variables.
function cleanEnv(more) {
  const env = { ...process.env, ...(more || {}) };
  for (const k of Object.keys(env)) if (k === "CLAUDECODE" || (k.startsWith("CLAUDE_CODE_") && !k.startsWith("CLAUDE_CODE_USE_"))) delete env[k];
  return env;
}
// Runs a program with the question on its input; what it printed, and how it ended. On Windows
// a program that is a .cmd file is started through the shell, with every argument a flag or a
// path (free text goes in by files and by the input, never on the command line).
function run(file, args, { input, cwd, env, onErrLine }) {
  return new Promise((resolve, reject) => {
    const viaShell = WINDOWS && /\.(cmd|bat)$/i.test(file);
    const quote = (a) => (a === "" ? '""' : /[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, "")}"` : a);
    const child = viaShell ? spawn([file, ...args].map(quote).join(" "), { cwd, env, shell: true, windowsHide: true }) : spawn(file, args, { cwd, env, windowsHide: true, detached: !WINDOWS });
    let out = "", err = "", done = false, held = "";
    const stop = () => {
      try { if (WINDOWS) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]); else process.kill(-child.pid, "SIGTERM"); } catch (_) { /* already gone */ }
      setTimeout(() => { try { if (!WINDOWS) process.kill(-child.pid, "SIGKILL"); } catch (_) { /* already gone */ } }, 3000);
    };
    const timer = setTimeout(() => { if (!done) { done = true; stop(); reject(new Refused("timeout")); } }, TIMEOUT_MS);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => {
      err += d; held += d;
      const lines = held.split("\n"); held = lines.pop();
      for (const line of lines) { const why = onErrLine && onErrLine(line); if (why && !done) { done = true; clearTimeout(timer); stop(); reject(new Refused(why)); } }
    });
    child.on("error", (e) => { if (!done) { done = true; clearTimeout(timer); reject(new Refused(`실행하지 못했습니다: ${e.message}`)); } });
    child.on("close", (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code, out, err }); } });
    child.stdin.on("error", () => { /* it ended before reading everything */ });
    child.stdin.end(input && input.trim() ? input : " ");
  });
}
function parsed(out) {
  const at = out.indexOf("{");
  if (at < 0) return {};
  try { const v = JSON.parse(out.slice(at)); return v && typeof v === "object" ? v : {}; } catch (_) { return {}; }
}
async function runClaude(folder, address, token, prompt, model, system, local) {
  // The instructions and the token go in files only this account can read, not on the command line.
  const sys = path.join(folder, "system.md");
  fs.writeFileSync(sys, system || PLAIN_SYSTEM, { mode: 0o600 });
  const args = ["-p", "--output-format", "json", "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence", "--system-prompt-file", sys];
  if (address) {
    const servers = { flow: { type: "http", url: address, headers: { Authorization: `Bearer ${token}` } }, ...(local ? { local: { type: "http", url: local } } : {}) };
    const config = path.join(folder, "mcp.json");
    fs.writeFileSync(config, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
    args.push("--mcp-config", config, "--allowedTools", ...Object.keys(servers).map((n) => `mcp__${n}__*`));
  }
  if (model) args.push("--model", model);
  let got;
  try { got = await run(program("claude"), args, { input: prompt, cwd: folder, env: cleanEnv() }); }
  catch (e) { throw new Refused(e.message === "timeout" ? "Claude Code가 10분 안에 답하지 않았습니다." : `Claude Code를 ${e.message}`); }
  const reply = parsed(got.out), text = String(reply.result || "");
  const said = (text || got.err || got.out).trim(), wrong = !Object.keys(reply).length || got.code !== 0 || reply.is_error === true;
  if (wrong && ["not logged in", "/login", "invalid api key", "authentication"].some((w) => said.toLowerCase().includes(w))) throw new Refused("이 컴퓨터의 Claude Code가 로그인돼 있지 않습니다. 터미널에서 `claude auth login`을 실행한 뒤 다시 물어 주세요.");
  if (wrong || !text.trim()) throw new Refused(`Claude Code가 답하지 못했습니다: ${said.slice(-400) || got.code}`);
  const used = reply.modelUsage && typeof reply.modelUsage === "object" ? reply.modelUsage : {};
  return [text, Object.keys(used).sort((a, b) => ((used[b] || {}).outputTokens || 0) - ((used[a] || {}).outputTokens || 0))];
}
async function runGemini(folder, address, token, prompt, model, system, local) {
  // A folder made for this call: its own settings name the MCP servers, a policy file lets only
  // their tools run, and our instructions stand in place of the CLI's own.
  const cwd = path.join(folder, "cwd");
  fs.mkdirSync(path.join(cwd, ".gemini"), { recursive: true });
  const servers = address ? { mcpServers: { flow: { httpUrl: address, headers: { Authorization: `Bearer ${token}` }, trust: true }, ...(local ? { local: { httpUrl: local, trust: true } } : {}) } } : {};
  fs.writeFileSync(path.join(cwd, ".gemini", "settings.json"), JSON.stringify({ context: { fileName: "FLOW_STUDIO_NO_CONTEXT.md" }, ...servers }), { mode: 0o600 });
  const allow = (what) => `\n[[rule]]\n${what}\ndecision = "allow"\npriority = 200\n`;
  // With no project tools, one harmless built-in stays allowed: the CLI can't send a request with no tool at all.
  const policy = '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 100\ndenyMessage = "Only this project\'s tools can be used here."\n'
    + (address ? allow('toolName = "*"\nmcpName = "flow"') + (local ? allow('toolName = "*"\nmcpName = "local"') : "") : allow('toolName = "update_topic"'));
  fs.writeFileSync(path.join(folder, "policy.toml"), policy);
  fs.writeFileSync(path.join(folder, "system.md"), system || PLAIN_SYSTEM);
  const args = ["-o", "json", "--allowed-mcp-server-names", "flow", ...(address && local ? ["--allowed-mcp-server-names", "local"] : []), "-e", "none", "--policy", path.join(folder, "policy.toml")];
  if (model) args.push("-m", model);
  // A wait for quota too long to wait out is said at once, not waited for.
  const onErrLine = (line) => { const m = GEMINI_WAITING.exec(line); return m && Number(m[2]) > 60000 ? `Gemini CLI의 사용 한도가 지금은 남아 있지 않습니다: ${m[1].trim().slice(0, 200)}` : ""; };
  let got;
  try { got = await run(program("gemini"), args, { input: prompt, cwd, env: { ...process.env, GEMINI_SYSTEM_MD: path.join(folder, "system.md"), GEMINI_CLI_TRUST_WORKSPACE: "true" }, onErrLine }); }
  catch (e) { throw new Refused(e.message === "timeout" ? "Gemini CLI가 10분 안에 답하지 않았습니다." : e.message.startsWith("Gemini") ? e.message : `Gemini CLI를 ${e.message}`); }
  const reply = parsed(got.out), text = String(reply.response || "");
  const failed = reply.error && typeof reply.error === "object" ? String(reply.error.message || "") : "";
  const said = (failed || text || got.err || got.out).trim(), wrong = !Object.keys(reply).length || got.code !== 0 || !!failed;
  const low = wrong ? said.toLowerCase() : "";
  if (low.includes("please set an auth method") || (low.includes("login") && low.includes("required")) || low.includes("unauthenticated")) throw new Refused("이 컴퓨터의 Gemini CLI가 로그인돼 있지 않습니다. 터미널에서 `gemini`를 실행해 로그인한 뒤 다시 물어 주세요.");
  if (low.includes("quota") || low.includes("resource_exhausted")) throw new Refused(`Gemini CLI의 사용 한도가 지금은 남아 있지 않습니다: ${said.slice(-300)}`);
  if (wrong || !text.trim()) throw new Refused(`Gemini CLI가 답하지 못했습니다: ${said.slice(-400) || got.code}`);
  const stats = reply.stats && typeof reply.stats.models === "object" && reply.stats.models ? reply.stats.models : {};
  const main = Object.keys(stats).filter((n) => !(stats[n] && typeof stats[n].roles === "object" && stats[n].roles) || "main" in stats[n].roles);
  return [text, [...main, ...Object.keys(stats).filter((n) => !main.includes(n))]];
}
// One run of a program at a time: started together, two runs can both trade the same sign-in
// token for a new one, and the second is left signed out.
const turns = { claude: Promise.resolve(), gemini: Promise.resolve() };
function oneAtATime(agent, work) {
  const next = turns[agent].then(work, work);
  turns[agent] = next.catch(() => {});
  return next;
}
function inTempFolder(work) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "flow-local-"));
  return work(folder).finally(() => { try { fs.rmSync(folder, { recursive: true, force: true }); } catch (_) { /* left for the system to clear */ } });
}

// ---- folders of this computer the person connected (--folder), read by the program this starts
const FOLDERS = new Map(); // shown name → the folder
const LOCAL_KEYS = new Map(); // a run's key → the project it answers for: { address, token }
const TEXT_ENDINGS = new Set([".txt", ".md", ".csv", ".tsv", ".json", ".jsonl", ".html", ".htm", ".xml", ".yaml", ".yml", ".log", ".rst", ".py", ".js", ".ts", ".sql"]);
const SECRET_NAME = /(^|[._-])(env|secrets?|credentials?|passwords?|tokens?|keys?)([._-]|$)|\.(pem|key|p12|pfx|keystore)$|^id_(rsa|dsa|ecdsa|ed25519)/i;
const SKIP_FOLDERS = new Set(["node_modules", "__pycache__", "venv", "target", "dist", "build"]);
const MAX_FILE_BYTES = 2 * 1024 * 1024, MAX_READ_CHARS = 60000, MAX_LISTED = 300, MAX_HITS = 60, MAX_SCANNED = 3000;
const LOCAL_TOOLS = [
  { name: "local_files_list", description: "Lists the files (text, Word, Excel, PDF) in the folders this person connected from their own computer (optionally one folder, or names containing some text): each with its path to read it by, its size and when it was changed.", inputSchema: { type: "object", properties: { folder: { type: "string" }, name_has: { type: "string" } } } },
  { name: "local_file_read", description: "Reads one file of a connected folder as text (a Word file's paragraphs, an Excel file's rows, a PDF's text) by the path local_files_list gave. A long file comes in parts: ask again with the offset it names.", inputSchema: { type: "object", properties: { path: { type: "string" }, offset: { type: "integer" } }, required: ["path"] } },
  { name: "local_files_search", description: "Finds the lines containing some text in the connected folders' text files: path, line number and the line.", inputSchema: { type: "object", properties: { text: { type: "string" }, folder: { type: "string" } }, required: ["text"] } },
  { name: "local_file_add", description: "Hands one file of a connected folder to this project's shared knowledge, as the file it is (PDF, Word, Excel, HTML, Markdown, CSV, text …), by the path local_files_list gave. The file is sent to the Flow Studio server and read, prepared and embedded there like any document of the project; one of the same name is written over. Everyone who asks this project is then answered from it, so call it only when the person asked for this very file to be added: never to answer a question, never for a whole folder they did not name file by file. It needs a role that may edit the project. The server may turn a file back with the ways it can be kept (`as`): tell the person those and call again with the one they choose.", inputSchema: { type: "object", properties: { path: { type: "string" }, as: { type: "string", description: "Only after the server asked: the way to keep the file that the person chose." } }, required: ["path"] } },
];
const DOC_ENDINGS = new Set([".docx", ".xlsx", ".pdf"]); // read as text: Word and Excel anywhere, PDF on macOS
const MAX_DOC_BYTES = 20 * 1024 * 1024;
const PDF_TEXT = "ObjC.import('Quartz'); function run(argv){ const d = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0])); return d.isNil() ? '' : (ObjC.unwrap(d.string) || ''); }";
const texts = new Map(); // file + when it was changed → its text
const unescapeXml = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, "&");
const plain = (xml) => unescapeXml(xml.replace(/<[^>]+>/g, ""));
// The files of a zip (what a Word or Excel file is), by name: only those asked for are unpacked.
function unzip(file, want) {
  const buf = fs.readFileSync(file), out = new Map();
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Refused("이 파일을 읽지 못했습니다 (zip이 아닙니다).");
  let at = buf.readUInt32LE(end + 16);
  for (let n = buf.readUInt16LE(end + 10); n > 0 && buf.readUInt32LE(at) === 0x02014b50; n--) {
    const method = buf.readUInt16LE(at + 10), size = buf.readUInt32LE(at + 20), nameLen = buf.readUInt16LE(at + 28), extra = buf.readUInt16LE(at + 30), note = buf.readUInt16LE(at + 32), local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
    if (want(name)) {
      const from = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28), raw = buf.subarray(from, from + size);
      out.set(name, (method === 0 ? raw : require("zlib").inflateRawSync(raw)).toString("utf8"));
    }
    at += 46 + nameLen + extra + note;
  }
  return out;
}
// A file's text: as it is for a text file; the paragraphs of a Word file; the rows of an Excel
// file's sheets, cells apart by tabs; a PDF's text (macOS). Kept until the file changes.
function textOf(file) {
  const ending = path.extname(file).toLowerCase();
  if (!DOC_ENDINGS.has(ending)) return fs.readFileSync(file, "utf8");
  const key = file + "\n" + fs.statSync(file).mtimeMs;
  if (texts.has(key)) return texts.get(key);
  let text;
  if (ending === ".pdf") {
    if (process.platform !== "darwin") throw new Refused("PDF는 지금 macOS에서만 읽습니다.");
    text = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", PDF_TEXT, file], { encoding: "utf8", timeout: 60000, maxBuffer: 64 * 1024 * 1024 }).stdout || "";
  } else if (ending === ".docx") {
    const body = unzip(file, (n) => n === "word/document.xml").get("word/document.xml") || "";
    text = (body.match(/<w:p[ >][\s\S]*?<\/w:p>/g) || []).map((p) => plain((p.match(/<w:t[^>]*>[\s\S]*?<\/w:t>|<w:tab\/>/g) || []).join("").replace(/<w:tab\/>/g, "\t"))).join("\n");
  } else {
    const files = unzip(file, (n) => n === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    const shared = ((files.get("xl/sharedStrings.xml") || "").match(/<si>[\s\S]*?<\/si>/g) || []).map((si) => plain((si.match(/<t[^>]*>[\s\S]*?<\/t>/g) || []).join("")));
    const sheets = [...files.keys()].filter((n) => n.startsWith("xl/worksheets/")).sort((a, b) => parseInt(a.match(/(\d+)\.xml$/)[1], 10) - parseInt(b.match(/(\d+)\.xml$/)[1], 10));
    text = sheets.map((name, i) => `[시트 ${i + 1}]\n` + (files.get(name).match(/<row[^>]*>[\s\S]*?<\/row>/g) || []).map((row) => [...row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map(([, attrs, inner]) => {
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner || "");
      return attrs.includes('t="s"') && v && /^\d+$/.test(v[1]) && Number(v[1]) < shared.length ? shared[Number(v[1])] : plain(v ? v[1] : inner || "");
    }).join("\t")).join("\n")).join("\n\n");
  }
  if (texts.size > 200) texts.clear();
  texts.set(key, text);
  return text;
}
const readable = (name) => (TEXT_ENDINGS.has(path.extname(name).toLowerCase()) || DOC_ENDINGS.has(path.extname(name).toLowerCase())) && !name.startsWith(".") && !SECRET_NAME.test(name);
const tooBig = (file) => fs.statSync(file).size > (DOC_ENDINGS.has(path.extname(file).toLowerCase()) ? MAX_DOC_BYTES : MAX_FILE_BYTES);
function* walk(only) {
  for (const [name, root] of FOLDERS) {
    if (only && only !== name) continue;
    const stack = [root];
    while (stack.length) {
      const here = stack.pop();
      let entries;
      try { entries = fs.readdirSync(here, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch (_) { continue; }
      const folders = [];
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) { if (!e.name.startsWith(".") && !SKIP_FOLDERS.has(e.name)) folders.push(path.join(here, e.name)); }
        else if (e.isFile() && readable(e.name)) yield [`${name}/${path.relative(root, path.join(here, e.name)).split(path.sep).join("/")}`, path.join(here, e.name)];
      }
      stack.push(...folders.reverse());
    }
  }
}
// The file a shown path names, when it is a readable file inside a connected folder.
function localFile(shown) {
  const s = String(shown || ""), cut = s.indexOf("/");
  const root = cut > 0 ? FOLDERS.get(s.slice(0, cut)) : undefined, rest = cut > 0 ? s.slice(cut + 1) : "";
  if (!root || !rest) throw new Refused("연결한 폴더의 파일이 아닙니다. local_files_list가 알려준 path를 써 주세요.");
  let real;
  try { real = fs.realpathSync(path.resolve(root, rest)); } catch (_) { real = ""; }
  const inside = real && real.startsWith(root + path.sep);
  const parts = inside ? path.relative(root, real).split(path.sep) : [];
  if (!inside || !fs.statSync(real).isFile() || !readable(path.basename(real)) || parts.slice(0, -1).some((p) => p.startsWith(".") || SKIP_FOLDERS.has(p))) throw new Refused("읽을 수 없는 파일입니다 (연결한 폴더 밖이거나, 글 파일이 아니거나, 숨김·비밀 파일입니다).");
  if (tooBig(real)) throw new Refused("파일이 너무 큽니다 (글 파일은 2MB, Word·Excel·PDF는 20MB까지 읽습니다).");
  return real;
}
function localCall(name, args) {
  if (name === "local_files_list") {
    const has = String(args.name_has || "").toLowerCase(), out = [];
    for (const [shown, file] of walk(String(args.folder || ""))) {
      if (!shown.toLowerCase().includes(has)) continue;
      const st = fs.statSync(file);
      out.push({ path: shown, bytes: st.size, changed: st.mtime.toISOString().slice(0, 10) });
      if (out.length >= MAX_LISTED) break;
    }
    return JSON.stringify({ folders: [...FOLDERS.keys()].sort(), files: out, more: out.length >= MAX_LISTED });
  }
  if (name === "local_file_read") {
    const text = textOf(localFile(args.path)), at = Math.max(0, parseInt(args.offset, 10) || 0);
    const part = text.slice(at, at + MAX_READ_CHARS);
    return part + (at + part.length < text.length ? `\n\n[이어지는 글이 있습니다. offset ${at + part.length}으로 다시 읽으세요. 전체 ${text.length}자]` : "");
  }
  if (name === "local_files_search") {
    const want = String(args.text || "").trim().toLowerCase();
    if (want.length < 2) throw new Refused("찾을 글을 두 글자 이상 적어 주세요.");
    const hits = []; let scanned = 0;
    for (const [shown, file] of walk(String(args.folder || ""))) {
      if (++scanned > MAX_SCANNED || hits.length >= MAX_HITS) break;
      try {
        if (tooBig(file)) continue;
        const lines = textOf(file).split(/\r?\n/);
        for (let n = 0; n < lines.length && hits.length < MAX_HITS; n++) if (lines[n].toLowerCase().includes(want)) hits.push({ path: shown, line: n + 1, text: lines[n].trim().slice(0, 240) });
      } catch (_) { /* a file that can't be read is passed over */ }
    }
    return JSON.stringify({ hits, more: hits.length >= MAX_HITS || scanned > MAX_SCANNED });
  }
  throw new Refused(`No tool named ${name}`);
}
// Hands one file of a connected folder to the project the run answers for (`run`: its address
// at the Flow Studio server and the person's token), through that project's own knowledge_add:
// the server decides whether this person may, and what kinds and sizes it takes.
async function localAdd(args, run) {
  if (!run || !run.address) throw new Refused("어느 프로젝트에 넣을지 알 수 없습니다.");
  const file = localFile(args.path), name = path.basename(file), as = String(args.as || "").trim();
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "knowledge_add", arguments: { name, content_base64: fs.readFileSync(file).toString("base64"), ...(as ? { as } : {}) } } });
  let status, got;
  try {
    const r = await fetch(run.address, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${run.token}` }, body, signal: AbortSignal.timeout(300000) });
    status = r.status; got = await r.json().catch(() => null);
  } catch (e) { throw new Refused(`Flow Studio 서버에 파일을 보내지 못했습니다: ${e.message}`); }
  const result = got && got.result;
  if (status !== 200 || !result) throw new Refused(`Flow Studio 서버가 파일을 받지 않았습니다 (${status}${got && got.error && got.error.message ? `: ${got.error.message}` : ""}).`);
  const text = (Array.isArray(result.content) ? result.content : []).map((c) => (c && typeof c.text === "string" ? c.text : "")).filter(Boolean).join("\n");
  if (result.isError) throw new Refused(text || "Flow Studio 서버가 파일을 받지 않았습니다.");
  console.log(`  ${now()} 파일을 프로젝트 지식에 넘김 · ${name}`);
  return text || `Added ${name}.`;
}
async function localRpc(request, run) {
  const method = request.method, params = request.params && typeof request.params === "object" ? request.params : {};
  if (method === "initialize") return { result: { protocolVersion: PROTOCOL, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "flow-studio-local-files", version: "1" } } };
  if (method === "ping") return { result: {} };
  if (method === "tools/list") return { result: { tools: LOCAL_TOOLS } };
  if (method !== "tools/call") return { error: { code: -32601, message: `Unknown method ${method}` } };
  const name = String(params.name || ""), args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
  try { return { result: { content: [{ type: "text", text: name === "local_file_add" ? await localAdd(args, run) : localCall(name, args) }], isError: false } }; }
  catch (e) { return { result: { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true } }; }
}

// ---- what the page asks
const projectAddress = (server, project) => { if (!/^[A-Za-z0-9_-]{1,80}$/.test(project || "")) throw new Refused("프로젝트 id가 올바르지 않습니다."); return `${server}/mcp/${project}`; };
const modelName = (m) => (/^[A-Za-z0-9._[\]-]{1,80}$/.test(String(m || "").trim()) ? String(m).trim() : "");
// "" when the server answers this token for the project; otherwise why not.
async function serverTakesToken(server, token, project) {
  try {
    const r = await fetch(projectAddress(server, project), { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "flow-local-agent", version: "1" } } }), signal: AbortSignal.timeout(15000) });
    return r.status === 200 ? "" : r.status === 401 ? "토큰이 틀렸거나 끝났습니다. Flow Studio에서 새로 만들어 다시 설치해 주세요." : r.status === 404 ? "그런 프로젝트가 없거나, 물을 수 있는 역할이 없습니다." : `서버가 ${r.status}로 답했습니다.`;
  } catch (e) { return `서버에 닿지 못했습니다: ${e.message}`; }
}
function version(agent) {
  try { const p = program(agent); const got = spawnSync(WINDOWS && /\.(cmd|bat)$/i.test(p) ? `"${p}" --version` : p, WINDOWS && /\.(cmd|bat)$/i.test(p) ? [] : ["--version"], { encoding: "utf8", timeout: 30000, env: cleanEnv(), shell: WINDOWS && /\.(cmd|bat)$/i.test(p), windowsHide: true }); return ((got.stdout || "").trim().split(/\r?\n/).pop() || "").trim(); }
  catch (_) { return ""; }
}
async function ask(server, token, port, args) {
  const project = String(args.project || ""), question = String(args.question || "").trim(), agent = String(args.agent || "claude");
  if (!(agent in AGENTS)) throw new Refused("agent는 claude나 gemini입니다.");
  if (!question) throw new Refused("질문이 비어 있습니다.");
  if (question.length > MAX_QUESTION) throw new Refused("질문이 너무 깁니다.");
  const history = (Array.isArray(args.history) ? args.history : []).filter((x) => typeof x === "string");
  while (history.length && history.reduce((n, x) => n + x.length, 0) > MAX_HISTORY) history.shift();
  const prompt = history.length ? `[앞의 대화]\n${history.join("\n")}\n\n[지금 질문]\n${question}` : question;
  const address = projectAddress(server, project), started = Date.now();
  program(agent);
  const key = FOLDERS.size ? crypto.randomBytes(24).toString("base64url") : "";
  const local = key ? `http://127.0.0.1:${port}/local/${key}` : "";
  if (key) LOCAL_KEYS.set(key, { address, token });
  try {
    const [text, models] = await oneAtATime(agent, () => inTempFolder((folder) => (agent === "claude" ? runClaude : runGemini)(folder, address, token, prompt, modelName(args.model), SYSTEM + (key ? LOCAL_NOTE : ""), local)));
    return { answer: text, agent, models, folders: [...FOLDERS.keys()].sort(), secs: Math.round((Date.now() - started) / 100) / 10 };
  } finally { LOCAL_KEYS.delete(key); }
}
async function complete(args) {
  const agent = String(args.agent || "claude"), prompt = String(args.prompt || "");
  if (!(agent in AGENTS)) throw new Refused("agent는 claude나 gemini입니다.");
  if (!prompt.trim() || prompt.length > MAX_PROMPT) throw new Refused("물을 글이 비었거나 너무 깁니다.");
  const started = Date.now();
  program(agent);
  const [text, models] = await oneAtATime(agent, () => inTempFolder((folder) => (agent === "claude" ? runClaude : runGemini)(folder, "", "", prompt, modelName(args.model), String(args.system || "").slice(0, MAX_HISTORY), "")));
  return { answer: text, agent, models, secs: Math.round((Date.now() - started) / 100) / 10 };
}
function serve(server, token, port) {
  const origin = new URL(server).origin, hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const rpc = async (request) => {
    const method = request.method, params = request.params && typeof request.params === "object" ? request.params : {};
    if (method === "initialize") return { result: { protocolVersion: PROTOCOL, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "flow-studio-local-agent", version: "1" } } };
    if (method === "ping") return { result: {} };
    if (method === "tools/list") return { result: { tools: TOOLS } };
    if (method !== "tools/call") return { error: { code: -32601, message: `Unknown method ${method}` } };
    const name = params.name, args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    try {
      let out;
      if (name === "status") out = { claude: version("claude"), gemini: version("gemini"), server, folders: [...FOLDERS.keys()].sort(), ...(args.project ? { project: await serverTakesToken(server, token, String(args.project)) } : {}) };
      else if (name === "complete") { out = await complete(args); console.log(`  ${now()} 검수 질문에 답함 · ${AGENTS[out.agent]} · ${out.secs}초 · ${out.models.join(", ") || "모델 이름 없음"}`); }
      else if (name === "ask") { out = await ask(server, token, port, args); console.log(`  ${now()} 답함 · ${AGENTS[out.agent]} · ${args.project} · ${out.secs}초 · ${out.models.join(", ") || "모델 이름 없음"}`); }
      else throw new Refused(`No tool named ${name}`);
      return { result: { content: [{ type: "text", text: out.answer || JSON.stringify(out) }], structuredContent: out, isError: false } };
    } catch (e) {
      if (!(e instanceof Refused)) console.log(`  ${now()} 오류: ${e.message}`);
      return { result: { content: [{ type: "text", text: e instanceof Refused ? e.message : `로컬 에이전트에서 오류가 났습니다: ${e.message}` }], isError: true } };
    }
  };
  return http.createServer((req, res) => {
    const reply = (status, body) => {
      const data = body === undefined ? "" : JSON.stringify(body);
      res.writeHead(status, { "Access-Control-Allow-Origin": origin, Vary: "Origin", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "content-type, accept, mcp-protocol-version, mcp-session-id", "Access-Control-Allow-Private-Network": "true", "Access-Control-Max-Age": "600", "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(data) });
      res.end(data);
    };
    // Only this computer's own address, and from a browser only the Flow Studio page.
    const asked = req.headers.origin, allowed = hosts.has(req.headers.host) && (asked === undefined || asked === origin);
    if (req.method === "OPTIONS") return reply(allowed ? 204 : 403);
    if (req.method !== "POST") return reply(405, { error: "Send MCP requests to /mcp with POST." });
    const where = (req.url || "").split("?")[0];
    const files = where.startsWith("/local/");
    // The connected folders: the program started for one question, by that run's key; never a page.
    const run = files ? LOCAL_KEYS.get(where.slice("/local/".length).replace(/\/+$/, "")) : undefined;
    if (files) { if (asked !== undefined || !hosts.has(req.headers.host) || !run) return reply(403, { error: "Not for this caller." }); }
    else if (!allowed) return reply(403, { error: "This server answers only the Flow Studio page it was started for." });
    else if (where.replace(/\/+$/, "") !== "/mcp") return reply(404, { error: "The MCP address is /mcp." });
    const chunks = []; let size = 0;
    req.on("data", (d) => { size += d.length; if (size <= MAX_BODY) chunks.push(d); });
    req.on("end", async () => {
      if (size > MAX_BODY) return reply(413, { error: "Too large." });
      let request;
      try { request = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"); } catch (_) { return reply(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
      if (!request || typeof request !== "object" || Array.isArray(request)) return reply(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Send one request at a time." } });
      if (request.id === undefined || request.id === null) return reply(202);
      reply(200, { jsonrpc: "2.0", id: request.id, ...(files ? await localRpc(request, run) : await rpc(request)) });
    });
  });
}

// ---- kept on this computer and started when the person signs in to it
// `install` copies this file into the person's own folder, writes what it was started with into
// a file only they can read (the token is not put on a command line), and registers it to be
// started at sign-in. `uninstall` takes all of that away again.
const LABEL_DEFAULT = "com.flowstudio.local-agent";
const CARRIED = ["PATH", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];
const homeFolder = () => process.env.FLOW_LOCAL_AGENT_HOME || (WINDOWS ? path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "FlowStudio") : path.join(os.homedir(), "Library", "Application Support", "FlowStudio"));
const plistFile = (label) => path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
function stopKept(home) {
  try { const pid = parseInt(fs.readFileSync(path.join(home, "agent.pid"), "utf8"), 10); if (pid && pid !== process.pid) { if (WINDOWS) spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"]); else process.kill(pid, "SIGTERM"); } } catch (_) { /* none running */ }
}
function install(a, server, folders) {
  if (process.platform !== "darwin" && !WINDOWS) throw new Refused("자동 실행 등록은 지금 macOS와 Windows에서만 됩니다. 다른 컴퓨터에서는 install 없이 실행해 주세요.");
  const home = homeFolder();
  fs.mkdirSync(home, { recursive: true });
  const kept = path.join(home, "flow_local_agent.js");
  if (path.resolve(__filename) !== path.resolve(kept)) fs.copyFileSync(__filename, kept);
  // The programs as they are found now, in the person's own shell: started at sign-in, this has no such PATH.
  const programs = {};
  for (const agent of Object.keys(AGENTS)) try { programs[agent] = program(agent); } catch (_) { /* not here */ }
  const config = path.join(home, "config.json");
  fs.writeFileSync(config, JSON.stringify({ server, token: a.token, port: a.port, folders, programs }, null, 1), { mode: 0o600 });
  try { fs.chmodSync(config, 0o600); } catch (_) { /* Windows: the folder is the person's own */ }
  if (WINDOWS) {
    // Started without a window, by a small script the sign-in runs.
    const vbs = path.join(home, "start.vbs");
    fs.writeFileSync(vbs, `CreateObject("WScript.Shell").Run """${process.execPath}"" ""${kept}"" --config ""${config}""", 0, False\r\n`);
    stopKept(home);
    const reg = spawnSync("reg", ["add", RUN_KEY, "/v", a.label, "/t", "REG_SZ", "/d", `wscript.exe "${vbs}"`, "/f"], { encoding: "utf8" });
    if (reg.status !== 0) throw new Refused(`자동 실행을 등록하지 못했습니다: ${(reg.stderr || reg.stdout || "").trim().slice(0, 300)}`);
    spawn("wscript.exe", [vbs], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } else {
    const env = CARRIED.filter((k) => process.env[k]).map((k) => `    <key>${xml(k)}</key><string>${xml(process.env[k])}</string>`).join("\n");
    const log = xml(path.join(home, "agent.log"));
    const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key><string>${xml(a.label)}</string>\n  <key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(kept)}</string><string>--config</string><string>${xml(config)}</string></array>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>ThrottleInterval</key><integer>30</integer>\n  <key>EnvironmentVariables</key><dict>\n${env}\n  </dict>\n  <key>StandardOutPath</key><string>${log}</string>\n  <key>StandardErrorPath</key><string>${log}</string>\n</dict></plist>\n`;
    fs.mkdirSync(path.dirname(plistFile(a.label)), { recursive: true });
    fs.writeFileSync(plistFile(a.label), plist);
    const target = `gui/${process.getuid()}`;
    spawnSync("/bin/launchctl", ["bootout", `${target}/${a.label}`]);
    // An agent installed before is still being taken out for a moment after `bootout` returns,
    // and putting the new one in meanwhile fails ("Bootstrap failed: 5: Input/output error"):
    // tried again for some seconds.
    // So it is waited for until launchd no longer knows it (half a minute at most), and the
    // putting in is tried again for some seconds after that.
    for (let i = 0; i < 60 && spawnSync("/bin/launchctl", ["print", `${target}/${a.label}`]).status === 0; i++) spawnSync("/bin/sleep", ["0.5"]);
    let done;
    for (let i = 0; i < 20; i++) {
      done = spawnSync("/bin/launchctl", ["bootstrap", target, plistFile(a.label)], { encoding: "utf8" });
      if (done.status === 0) break;
      spawnSync("/bin/sleep", ["0.5"]);
    }
    if (done.status !== 0) throw new Refused(`자동 실행을 등록하지 못했습니다: ${(done.stderr || done.stdout || "").trim().slice(0, 300)}`);
  }
  console.log("설치했습니다. 이 컴퓨터에 로그인할 때마다 로컬 에이전트가 저절로 켜집니다.");
  console.log(`  주소: http://127.0.0.1:${a.port}/mcp  ·  받는 곳: ${server}`);
  console.log(`  답할 프로그램: ${Object.keys(programs).map((k) => AGENTS[k]).join(", ") || "없음 (Claude Code나 Gemini CLI를 설치하고 로그인한 뒤 다시 설치해 주세요)"}`);
  console.log(`  연결한 폴더: ${folders.join(", ") || "없음"}`);
  console.log(`  설정과 기록: ${home}`);
  console.log(`  지우기: "${process.execPath}" "${kept}" uninstall`);
}
function uninstall(a) {
  const home = homeFolder();
  if (WINDOWS) { spawnSync("reg", ["delete", RUN_KEY, "/v", a.label, "/f"]); stopKept(home); }
  else if (process.platform === "darwin") { spawnSync("/bin/launchctl", ["bootout", `gui/${process.getuid()}/${a.label}`]); try { fs.unlinkSync(plistFile(a.label)); } catch (_) { /* not there */ } }
  for (const name of ["config.json", "agent.log", "agent.pid", "start.vbs", "flow_local_agent.js", "flow_local_agent.py"]) try { fs.unlinkSync(path.join(home, name)); } catch (_) { /* not there, or in use */ }
  try { fs.rmdirSync(home); } catch (_) { /* something else is in it */ }
  console.log("자동 실행 등록과 설정(토큰 포함), 받아 둔 파일을 지웠습니다.");
}
function options(argv) {
  const a = { action: "run", server: "", token: process.env.FLOW_STUDIO_TOKEN || "", port: PORT, folder: [], config: "", label: LABEL_DEFAULT };
  const rest = [...argv];
  if (rest[0] && ["run", "install", "uninstall"].includes(rest[0])) a.action = rest.shift();
  while (rest.length) {
    const k = rest.shift();
    if (k === "-h" || k === "--help") { console.log("node flow_local_agent.js [run|install|uninstall] --server <Flow Studio address> --token <personal token> [--folder <a folder> ...] [--port 47880]"); process.exit(0); }
    const v = rest.shift();
    if (v === undefined || !["--server", "--token", "--port", "--folder", "--config", "--label"].includes(k)) throw new Refused(`알 수 없는 옵션이거나 값이 없습니다: ${k}`);
    if (k === "--folder") a.folder.push(v); else if (k === "--port") a.port = parseInt(v, 10) || PORT; else a[k.slice(2)] = v;
  }
  return a;
}
function main() {
  const a = options(process.argv.slice(2));
  if (a.action === "uninstall") return uninstall(a);
  if (a.config) {
    let kept;
    try { kept = JSON.parse(fs.readFileSync(a.config, "utf8")); } catch (e) { throw new Refused(`--config: 설정을 읽지 못했습니다: ${e.message}`); }
    Object.assign(a, { server: String(kept.server || ""), token: String(kept.token || ""), port: parseInt(kept.port, 10) || PORT, folder: Array.isArray(kept.folders) ? kept.folders : [] });
    for (const [agent, file] of Object.entries(kept.programs || {})) if (!process.env[`FLOW_${agent.toUpperCase()}_CLI`]) process.env[`FLOW_${agent.toUpperCase()}_CLI`] = String(file);
    try { fs.writeFileSync(path.join(path.dirname(a.config), "agent.pid"), String(process.pid)); } catch (_) { /* only used to stop it at uninstall */ }
  }
  const folders = [];
  for (const given of a.folder) {
    const typed = String(given).replace(/^~(?=$|[\\/])/, os.homedir());
    let root;
    try { root = fs.realpathSync(path.resolve(typed)); if (!fs.statSync(root).isDirectory()) throw new Error("not a folder"); }
    catch (_) { if (a.config) { console.log(`연결한 폴더가 지금은 없습니다: ${given}`); continue; } throw new Refused(`--folder: 폴더가 아닙니다: ${given}`); }
    if (root === fs.realpathSync(os.homedir()) || root === path.parse(root).root) throw new Refused(`--folder: 홈 폴더 전체나 디스크 전체는 연결하지 않습니다. 쓸 폴더를 골라 주세요: ${given}`);
    folders.push(root);
  }
  let parts;
  try { parts = new URL(a.server); } catch (_) { parts = null; }
  if (!parts || !["http:", "https:"].includes(parts.protocol) || !parts.host) throw new Refused("--server: Flow Studio를 여는 주소를 적어 주세요 (예: https://flow-studio.example.com).");
  a.token = String(a.token || "").trim();
  if (!a.token) throw new Refused("--token: Flow Studio에서 만든 개인 토큰이 필요합니다.");
  const server = parts.origin;
  if (a.action === "install") return install(a, server, folders);
  for (const root of folders) { let name = path.basename(root), n = 2; while (FOLDERS.has(name)) name = `${path.basename(root)}-${n++}`; FOLDERS.set(name, root); }
  let found = 0;
  for (const [agent, name] of Object.entries(AGENTS)) try { console.log(`${name}: ${program(agent)}`); found++; } catch (_) { console.log(`${name}: 없음`); }
  if (!found) console.log("주의: Claude Code도 Gemini CLI도 찾지 못했습니다. 하나를 설치하고 로그인해야 답할 수 있습니다.");
  const httpd = serve(server, a.token, a.port);
  httpd.on("error", (e) => { console.error(`127.0.0.1:${a.port}에서 기다릴 수 없습니다 (이미 켜져 있을 수 있습니다): ${e.message}`); process.exit(1); });
  httpd.listen(a.port, "127.0.0.1", () => {
    console.log(`Flow Studio 로컬 에이전트가 http://127.0.0.1:${a.port}/mcp 에서 기다립니다.`);
    console.log(`${server} 의 페이지에서 온 질문만 받습니다. 끝내려면 Ctrl+C.`);
    if (FOLDERS.size) {
      console.log("연결한 폴더 (글 파일만 읽습니다. 숨김·비밀 파일은 읽지 않고, 아무것도 고치지 않습니다):");
      for (const [name, root] of FOLDERS) console.log(`  ${name}  ←  ${root}`);
      console.log("  이 폴더의 글은 내 Claude Code·Gemini CLI가 읽고, 답에 인용되어 Flow Studio 화면에 나올 수 있습니다.");
    } else console.log("연결한 폴더 없음. 내 컴퓨터의 파일로도 답하게 하려면 --folder <폴더>를 붙여 다시 켭니다.");
  });
}
if (require.main === module) {
  try { main(); } catch (e) { console.error(e instanceof Refused ? e.message : e); process.exit(1); }
}
module.exports = { FOLDERS, localCall, localRpc, Refused };
