#!/usr/bin/env node
// Nightly wiki update: fold the agent's recent sessions into wiki notes.
//   node _scripts/update-wiki.mjs [--dry-run]
// Config: <wiki>/_scripts/wiki.config.json, then flags override it.

import { spawnSync } from "node:child_process";
import {
  existsSync, readFileSync, writeFileSync, readdirSync, statSync, appendFileSync,
  mkdirSync, mkdtempSync, rmSync, chmodSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

const DEFAULTS = {
  wikiDir: process.env.WIKI_DIR || join(homedir(), "wiki"),
  sessionsDir: "",
  cli: "pi",
  cliArgs: [],
  provider: "",
  model: "",
  tools: "read,edit,write",
  allowRemote: false,
  allowDirty: false,
  maxChars: 60000,
  maxPerMessage: 2000,
  maxDeletions: 40,
  redact: true,
  git: true,
  localProviders: ["ollama", "lmstudio", "llama.cpp", "llama-server", "vllm", "koboldcpp", "gpt4all", "lmdeploy", "text-generation-webui", "oobabooga", "llamacpp"],
};

// Providers that are never local. Anything not in localProviders and not
// clearly local is refused too: model names alone do not prove where they run.
const CLOUD = /^(openai|anthropic|openrouter|groq|together|deepseek|mistral|xai|azure|azure-openai|google|gemini|vertex|bedrock|amazon|cohere|fireworks|huggingface|huggingface-inference|togetherai|anyrouter|opencode(-ai)?|github(-models)?|portkey|perplexity|nvidia|cloudflare|dashscope|moonshot|z-?ai|zhipu|qwen-(chat|dash))$/i;

const ALLOWED_PATHS = /^(people|projects|topics|clients)\//;
const ALLOWED_FILES = /^(index|todo)\.md$/;

function fail(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    switch (a) {
      case "--wiki-dir": out.wikiDir = resolve(next()); break;
      case "--sessions-dir": out.sessionsDir = resolve(next()); break;
      case "--cli": out.cli = next(); break;
      case "--cli-arg": out.cliArgs = [...(out.cliArgs || []), next()]; break;
      case "--model": out.model = next(); break;
      case "--provider": out.provider = next(); break;
      case "--tools": out.tools = next(); break;
      case "--local-provider": out.localProviders = [...(DEFAULTS.localProviders), next()]; break;
      case "--since": out.since = next(); break;
      case "--since-days": out.sinceDays = num(a, next()); break;
      case "--max-chars": out.maxChars = num(a, next()); break;
      case "--max-per-message": out.maxPerMessage = num(a, next()); break;
      case "--max-deletions": out.maxDeletions = num(a, next()); break;
      case "--no-redact": out.redact = false; break;
      case "--no-git": out.git = false; break;
      case "--allow-remote": out.allowRemote = true; break;
      case "--allow-dirty": out.allowDirty = true; break;
      case "--dry-run": out.dryRun = true; break;
      case "--help": out.help = true; break;
      default: throw new Error(`unknown flag ${a}`);
    }
  }
  return out;
}
function num(name, raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} wants a number, got "${raw}"`);
  return n;
}

function loadConfig(wikiDir) {
  const p = join(wikiDir, "_scripts", "wiki.config.json");
  if (!existsSync(p)) return {};
  const raw = JSON.parse(readFileSync(p, "utf8"));
  const o = {
    wikiDir: raw.wikiDir ? resolve(raw.wikiDir) : undefined,
    sessionsDir: raw.sessionsDir ? resolve(raw.sessionsDir) : undefined,
    cli: raw.cli, cliArgs: raw.cliArgs, provider: raw.provider, model: raw.model,
    tools: raw.tools, maxChars: raw.maxChars, maxPerMessage: raw.maxPerMessage,
    maxDeletions: raw.maxDeletions, allowRemote: raw.allowRemote, allowDirty: raw.allowDirty,
    redact: raw.redact, localProviders: raw.localProviders,
  };
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0)));
}

let args;
try { args = parseArgs(process.argv.slice(2)); } catch (e) { fail(String(e.message)); }
const cfg = { ...DEFAULTS, ...loadConfig(args.wikiDir || DEFAULTS.wikiDir) };
for (const k of ["wikiDir","sessionsDir","cli","cliArgs","provider","model","tools","localProviders","since","sinceDays","maxChars","maxPerMessage","maxDeletions","redact","git","allowRemote","allowDirty","dryRun","help"]) {
  if (args[k] !== undefined) cfg[k] = args[k];
}
if (cfg.help) { console.log(readFileSync(join(HERE, "usage.txt"), "utf8")); process.exit(0); }

const scriptDir = join(cfg.wikiDir, "_scripts");
const logDir = join(scriptDir, "logs");
mkdirSync(logDir, { recursive: true });
const logFile = join(logDir, `update-${new Date().toISOString().slice(0, 7)}.log`);
const stampFile = join(scriptDir, "last-run.txt");
const promptFile = join(scriptDir, "nightly-prompt.md");
const log = (m) => appendFileSync(logFile, `${new Date().toISOString()}  ${m}\n`);

// ---- guard: the digest is a day of chat; refuse to send it to a cloud model ----
function guardModel() {
  if (cfg.allowRemote) { log("allow-remote is ON: any model may be used"); return; }
  const prov = (cfg.provider || "").toLowerCase();
  if (!prov) fail(`refusing to run: no provider set. The model name alone does not prove it runs locally.\n  set "provider" in _scripts/wiki.config.json (a local one, e.g. "ollama"), or pass --allow-remote to override.`);
  if (CLOUD.test(prov)) fail(`refusing to run: provider "${cfg.provider}" is a cloud provider. Use a local model, or pass --allow-remote to override.`);
  const known = cfg.localProviders.some((p) => prov === String(p).toLowerCase());
  if (!known) fail(`refusing to run: provider "${cfg.provider}" is not in localProviders (${cfg.localProviders.join(", ")}).\n  add it with "localProviders" in _scripts/wiki.config.json only if it really runs on this machine, or pass --allow-remote.`);
}
if (!cfg.dryRun) guardModel();

// ---- where to read from (stamp keeps the previous finish moment) ----
const runStart = new Date();
let since = new Date(runStart.getTime() - 24 * 3600 * 1000);
if (existsSync(stampFile)) {
  const t = new Date(readFileSync(stampFile, "utf8").trim());
  if (!Number.isNaN(t.getTime())) since = t;
}
if (cfg.since) {
  const t = new Date(cfg.since);
  if (Number.isNaN(t.getTime())) fail(`bad --since ${cfg.since}`);
  since = t;
}
if (cfg.sinceDays) since = new Date(runStart.getTime() - cfg.sinceDays * 86400 * 1000);
log(`=== start, since ${since.toISOString()}`);

function sessionsRoot() {
  const c = [];
  if (cfg.sessionsDir) c.push(cfg.sessionsDir);
  if (process.env.PI_CODING_AGENT_SESSION_DIR) c.push(process.env.PI_CODING_AGENT_SESSION_DIR);
  if (process.env.PI_CODING_AGENT_DIR) c.push(join(process.env.PI_CODING_AGENT_DIR, "sessions"));
  c.push(join(homedir(), ".pi", "agent", "sessions"));
  return c.find((p) => existsSync(p)) || null;
}
const root = sessionsRoot();
if (!root) fail(`no session dir found (tried PI_CODING_AGENT_SESSION_DIR, PI_CODING_AGENT_DIR/sessions, ~/.pi/agent/sessions). Set sessionsDir in _scripts/wiki.config.json or pass --sessions-dir.`);

const seenFiles = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (name.endsWith(".jsonl") && st.mtime > since) seenFiles.push(p);
  }
})(root);
seenFiles.sort();
if (!seenFiles.length) {
  log("no new sessions");
  writeFileSync(stampFile, runStart.toISOString());
  console.log("no new sessions");
  process.exit(0);
}
log(`session files: ${seenFiles.length}`);

// ---- secrets first, then trimming: a cut key must not survive ----
const SECRET_PATTERNS = [
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "sk-[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "gh[p]-[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "github_pat-[redacted]"],
  [/\bhf_[A-Za-z0-9]{20,}\b/g, "hf-[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AKIA-[redacted]"],
  [/\bxox[abpor]-[A-Za-z0-9-]{10,}\b/g, "xox[b]-[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "AIza-[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "jwt-[redacted]"],
  [/(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----)/g, (m, a, b) => a + " [redacted] " + b],
  [/\bBearer\s+[A-Za-z0-9._-]{20,}\b/gi, "Bearer [redacted]"],
  [/((?:api[_-]?key|token|secret|password|passwd)\s*[:=]\s*)\S+/gi, (m, g) => g + "[redacted]"],
  [/https?:\/\/[^\s/:]+:[^\s@]*@[^\s/]+/g, "http://[redacted]@"],
  [/\b\d{12,19}\b/g, "[long-number-redacted]"],
];
function redact(s) {
  if (!cfg.redact) return { text: s, hits: -1 };
  let hits = 0;
  for (const [re, rep] of SECRET_PATTERNS) {
    s = s.replace(re, (...m) => { hits++; return typeof rep === "function" ? rep(...m) : rep; });
  }
  return { text: s, hits };
}

function textOf(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((c) => c && c.type === "text" && c.text).map((c) => c.text).join("\n");
  return "";
}

let digest = "";
let hits = 0;
let used = 0, kept = 0;
for (const f of seenFiles) {
  const header = `\n## session ${f}\n`;
  let body = "";
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== "message" || !e.message) continue;
    const msg = e.message;
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const when = new Date(e.timestamp || msg.timestamp || 0);
    if (!Number.isNaN(when.getTime()) && when <= since) { used++; continue; }   // already folded in a previous night
    let t = textOf(msg.content).trim();
    if (!t) continue;
    const r = redact(t); hits += Math.max(0, r.hits); t = r.text;
    if (t.length > cfg.maxPerMessage) { t = t.slice(0, cfg.maxPerMessage) + " …(cut)"; }
    body += `\n[${msg.role}] ${t}\n`;
    kept++;
  }
  if (body) digest += header + body;
}
let truncated = false;
if (digest.length > cfg.maxChars) {
  digest = "(older part trimmed for length; this run did not see everything)\n" + digest.slice(digest.length - cfg.maxChars);
  truncated = true;
  log(`digest truncated to ${cfg.maxChars} chars`);
}
log(`messages kept ${kept}, skipped older ${used}, redactions ${hits}`);
if (digest.trim().length < 50) {
  log("digest empty");
  writeFileSync(stampFile, runStart.toISOString());
  console.log("digest empty (no new messages)");
  process.exit(0);
}

const redactNote = cfg.redact ? `redactions ${hits}` : "redaction OFF";
if (cfg.dryRun) {
  const out = join(logDir, `dry-run-${runStart.toISOString().replace(/[:.]/g, "-")}.md`);
  writeFileSync(out, digest);
  log(`dry run: digest ${digest.length} chars -> ${out}`);
  console.log(`dry run: digest ${digest.length} chars, ${kept} messages, ${redactNote}${truncated ? ", TRUNCATED" : ""}\n  wrote ${out}\n  nothing sent to a model, nothing changed in the wiki`);
  process.exit(0);
}
if (truncated) console.log(`warning: digest was truncated to ${cfg.maxChars} chars; older content of that window was not processed. Raise --max-chars or lower --max-per-message.`);

if (!existsSync(promptFile)) fail(`missing ${promptFile} — put scripts/nightly-prompt.md there`);

// ---- wiki must be a clean git repo, so a rollback can undo this run ----
const isRepo = spawnSync("git", ["-C", cfg.wikiDir, "rev-parse", "--git-dir"], { encoding: "utf8" }).status === 0;
if (cfg.git && !isRepo) fail(`not a git repository: ${cfg.wikiDir}\n  run git init and commit the skeleton first, or pass --no-git (then the rollback guard is disabled).`);
if (isRepo) {
  const top = spawnSync("git", ["-C", cfg.wikiDir, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout.trim().replace(/[\\/]+$/, "").replace(/[\\/]/g, "/");
  const want = resolve(cfg.wikiDir).replace(/[\\/]+$/, "").replace(/[\\/]/g, "/");
  if (top && top.toLowerCase() !== want.toLowerCase()) {
    fail(`the wiki folder sits inside a bigger git repository:\n  repo root: ${top}\n  wiki:      ${want}\n  guards and rollback would touch the outer repository. Make ${want} its own git repo (git init there), or pass --no-git and take your own backup.`);
  }
}
let baseline = "";
let untrackedBefore = []; // rollback may only delete files this run created
if (isRepo) {
  const dirty = spawnSync("git", ["-C", cfg.wikiDir, "status", "--porcelain"], { encoding: "utf8" }).stdout
    .split("\n").filter((l) => l.trim() && !l.startsWith("?? ")).join("\n");
  if (dirty && !cfg.allowDirty) fail(`the wiki has uncommitted changes:\n${dirty}\n  commit them first (so a rollback can undo the nightly run), or pass --allow-dirty if you accept that.`);
  baseline = spawnSync("git", ["-C", cfg.wikiDir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  untrackedBefore = spawnSync("git", ["-C", cfg.wikiDir, "ls-files", "--others", "--exclude-standard"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  if (!baseline) fail("the wiki has no commits yet; commit the skeleton first.");
}

const dir = mkdtempSync(join(tmpdir(), "wiki-digest-"));
try { chmodSync(dir, 0o700); } catch {}
const digestFile = join(dir, "digest.md");
writeFileSync(digestFile, digest, { mode: 0o600 });
// a copy in the (gitignored) log folder, so a rollback can still be inspected
writeFileSync(join(logDir, `digest-${runStart.toISOString().slice(0, 10)}.md`), digest, { mode: 0o600 });
log(`digest chars ${digest.length}`);

// ---- run the agent ----
const piArgs = ["-p", "--no-session"];
if (cfg.provider) piArgs.push("--provider", cfg.provider);
if (cfg.model) piArgs.push("--model", cfg.model);
if (cfg.tools) piArgs.push("--tools", cfg.tools);   // no bash by default: the digest can carry injected instructions
piArgs.push(`@${promptFile}`, `@${digestFile}`,
  "Apply the rules in nightly-prompt.md to the digest above. Only touch .md files under people/, projects/, topics, clients and index.md, inside the current folder.");

function runAgent() {
  const argv = [cfg.cli, ...cfg.cliArgs, ...piArgs];
  if (process.platform === "win32") {
    // .cmd shims (pi.cmd) need a shell; quote every argument ourselves.
    const quote = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
    const cmd = argv.map(quote).join(" ");
    return spawnSync(cmd, { cwd: cfg.wikiDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, shell: true, windowsVerbatimArguments: true });
  }
  return spawnSync(argv[0], argv.slice(1), { cwd: cfg.wikiDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}
const run = runAgent();
if (run.error) log(`agent spawn error: ${run.error.message}`);
if (run.stdout) log(`agent stdout:\n${run.stdout}`);
if (run.stderr) log(`agent stderr:\n${run.stderr}`);
try { rmSync(dir, { recursive: true, force: true }); } catch {}
if (run.status !== 0) {
  log(`agent exit ${run.status ?? "null"}, stamp not updated`);
  fail(`agent CLI failed (exit ${run.status ?? "null"}; is the CLI installed? use --cli and --cli-arg). see ${logFile}`);
}

// ---- what did the agent touch? ----
function changed() {
  const a = spawnSync("git", ["-C", cfg.wikiDir, "diff", "--name-only", "HEAD"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  const b = spawnSync("git", ["-C", cfg.wikiDir, "ls-files", "--others", "--exclude-standard"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean)
    .filter((p) => !untrackedBefore.includes(p));   // pre-existing user files are not this run's work
  return [...a, ...b];
}
function rollback(why) {
  log(`rollback: ${why}`);
  spawnSync("git", ["-C", cfg.wikiDir, "reset", "--hard", baseline], { encoding: "utf8" });
  const created = changed().filter((p2) => !untrackedBefore.includes(p2));
  for (const f of created) { try { rmSync(join(cfg.wikiDir, f), { recursive: true, force: true }); } catch {} }
  console.error(`rolled back this run: ${why}\n  restore the digest from _scripts/logs/ if you need it again.`);
  process.exit(3);
}
const out = changed();
const outside = out.filter((p) => !(ALLOWED_PATHS.test(p) || ALLOWED_FILES.test(p)));
if (outside.length) rollback(`agent changed files outside the wiki notes:\n  ${outside.join("\n  ")}`);
if (!out.length) { log("no changes"); writeFileSync(stampFile, runStart.toISOString()); console.log("no changes"); process.exit(0); }

const nstat = spawnSync("git", ["-C", cfg.wikiDir, "diff", "--numstat", "HEAD"], { encoding: "utf8" }).stdout;
let dels = 0;
for (const l of nstat.split("\n")) { const m = l.match(/^(\d+)\t(\d+)\t/); if (m) dels += Number(m[2]); }
if (cfg.maxDeletions > 0 && dels > cfg.maxDeletions) rollback(`the agent removed ${dels} lines (> --max-deletions ${cfg.maxDeletions})`);

const targets = ["people", "projects", "topics", "clients", "index.md", "todo.md"].filter((p) => existsSync(join(cfg.wikiDir, p)));
const add = spawnSync("git", ["-C", cfg.wikiDir, "add", "-A", "--", ...targets], { encoding: "utf8" });
if (add.status !== 0) fail(`git add failed: ${add.stderr}`);
const c = spawnSync("git", ["-C", cfg.wikiDir, "commit", "-q", "-m", `wiki: nightly update ${runStart.toISOString().slice(0, 10)}`], { encoding: "utf8" });
if (c.status !== 0) fail(`git commit failed: ${c.stderr}\n  check git config user.name and user.email (the digest is still in _scripts/logs/)`);

writeFileSync(stampFile, runStart.toISOString());
log("=== done");
console.log(`done: ${out.length} files, ${dels} lines removed, ${redactNote}; review with: git -C ${cfg.wikiDir} show --stat HEAD`);
