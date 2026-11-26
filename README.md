# pi-wiki-memory

A personal knowledge base for coding agents, plus a nightly job that fills it in.

One sentence: **your agent already has a "remember my preferences" memory — this is a place for facts about people, projects and home life, kept as plain Markdown files you can read and diff.**

The nightly job needs Node.js, git and your agent's CLI. It reads that CLI's session logs; the layout it understands today is **Pi's** (`~/.pi/agent/sessions/**/*.jsonl`, flags `-p --no-session --tools`). Other CLIs work through `--cli`/`--cli-arg`, as long as someone teaches the reader their layout.

## Why a wiki instead of another memory plugin

Two kinds of things are worth keeping between sessions, and they belong in different places:

| kind | example | where it lives |
| --- | --- | --- |
| **how I work** | "show me the diff before committing", "heredocs break this shell" | the agent's own memory, auto-injected |
| **what is true** | who the contractor is, what was decided about the kitchen budget, which version we run | **a wiki folder of Markdown files** |

Memory plugins store the first kind, usually in a database with embeddings. The second kind is *your* data: you want to read it, edit it and see what changed. So it stays as files:

```
wiki/
  people/     example-person.md
  projects/   kitchen-renovation.md
  topics/     home-network.md
  clients/    example-plumber.md
  index.md    one line per file
  _examples/  format demos (delete these once you start)
  _scripts/   the nightly job, its prompt, its log
```

This repo is the **skeleton plus the tooling**: sample format files, a skill that tells the agent when to search and write, the nightly script, and scheduler recipes. Fork it, fill it in, keep it private.

## What the nightly job does

1. finds session `.jsonl` files changed since the last run, and takes **only user and assistant messages whose timestamp is after the last run** (no tool output, no old messages re-sent every night);
2. **redacts secrets before trimming anything** (`sk-`, `ghp_`, `github_pat_`, `hf_`, `AKIA`, `xox*`, `AIza`, JWT, `Bearer`, private-key blocks, `key=` values, credential URLs, long number strings), then writes the digest to a `0600` temp dir;
3. refuses to run unless the provider you set is in the `localProviders` list — cloud names are refused even if the model is called `qwen`;
4. requires a **clean git repo**, then calls the agent CLI with a tool allowlist of `read,edit,write` (no shell by default) plus `_scripts/nightly-prompt.md`;
5. checks the result: files outside `people/ projects/ topics/ clients/ index.md todo.md` → **hard rollback**; more removed lines than `maxDeletions` → **hard rollback**; otherwise one `git commit`, so the night is a `git diff` you can read and undo.

`--dry-run` builds the digest into `_scripts/logs/` and changes nothing: look at it before you let a model near your notes.

## Quick start

```bash
# 1. skeleton
git clone https://github.com/Ayshinko/pi-wiki-memory wiki
cd wiki && rm -rf .git && git init && git add -A && git commit -m "wiki: init"

# 2. point the job at your LOCAL model (it refuses without one)
cp _scripts/wiki.config.json.example _scripts/wiki.config.json
$EDITOR _scripts/wiki.config.json        # set provider + model

# 3. teach the agent the habit (Pi: ~/.pi/agent/skills/wiki; Claude Code: .claude/skills/wiki)
mkdir -p ~/.pi/agent/skills/wiki
cp skills/wiki/SKILL.md ~/.pi/agent/skills/wiki/SKILL.md

# 4. see what would be sent, without sending it
node _scripts/update-wiki.mjs --dry-run

# 5. first real run, by hand, once — then read the diff
node _scripts/update-wiki.mjs
git show --stat HEAD
```

Schedule it once you have read a diff: [docs/scheduling.md](docs/scheduling.md) — cron, systemd timer (`Persistent=true`, or a laptop that slept loses a day), and `_scripts/register-task.ps1` for Windows. `node _scripts/update-wiki.mjs --help` lists the flags; `_scripts/usage.txt` is the same text.

## Read before you run it

- **Read the diff.** A nightly commit is a diff, not an approval gate. Wrong facts sit there forever unless you notice them; the rollback guards catch a wrecking model, not a wrong addition.
- **Prompt injection is real here.** The digest contains assistant text, which may restate instructions from a page or a tool output. The nightly agent has file tools inside your wiki and no shell, so the blast radius is small, but it can still write nonsense — and `nightly-prompt.md` cannot force it, only the scope guard and your review can. Run early with `--max-deletions` low, and read every diff.
- **The model guard is coarse.** It checks the provider name against a list, not where the bytes actually go. A custom provider pointing at a cloud API passes the guard and leaves you to notice — `--dry-run` output is where you check.
- **Redaction is best effort.** It catches key shapes, not the password you typed in prose.
- **Do not add a public remote** without thinking: this wiki will hold people's names and home matters.
- **A small local model does a shallow job** and sometimes rewrites more than it adds; a bigger model costs you a nightly GPU run. Schedule it off-hours.
- `git config user.name` / `user.email` must be set or the commit step fails (logged in `_scripts/logs/`).
- No embeddings, no MCP server, no cloud sync: `git remote` is yours.

## Layout

```
skills/wiki/SKILL.md        teach the agent the habit
_examples/                  fictitious demo notes, showing the file format
people/ projects/ topics/ clients/     your notes (start empty)
index.md                    table of contents
_scripts/update-wiki.mjs    the nightly job
_scripts/nightly-prompt.md  what the model may write
_scripts/wiki.config.json   provider, model, limits (keep out of git)
_scripts/usage.txt          flags
```

## License

MIT
