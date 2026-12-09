# kerf

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/kerf-logo-dark.svg">
    <img src="./docs/assets/kerf-logo.svg" alt="kerf logo" width="400">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/kerf"><img src="https://img.shields.io/npm/v/kerf?label=npm" alt="npm version"></a>
  <a href="https://github.com/marcwoozie/kerf/actions/workflows/ci.yml"><img src="https://github.com/marcwoozie/kerf/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white" alt="Node.js 22 or later">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

<p align="center">
  <a href="./README.md">English</a> |
  <a href="./docs/README.ja.md">日本語</a>
</p>

<p align="center">
  <img src="./docs/assets/overview.png" alt="kerf showing startup tokens for a repository and a ranked list of suggestions" width="760">
</p>

kerf is a terminal UI for the context Claude Code loads at the start of every session. That includes your CLAUDE.md files, rules and auto memory, plus the description of each installed skill, command and subagent. kerf shows the token count of each item, lists what could be removed with the largest savings first, and lets you make the edits from there. It also reads your past sessions to find skills you never use, instructions you type again and again, and subagents whose results often have to be redone.

- See startup tokens per file, per CLAUDE.md section and per skill, measured by Claude Code's own `/context`
- Get suggestions ranked by how many tokens they save
- Fix them one by one, or the safe ones all at once with `kerf --autofix`
- Have Claude Code draft the changes that need judgement, such as trimming CLAUDE.md or rewriting an agent, using your session history
- Review every change as a diff before it's written; everything is backed up and can be undone

## Why kerf

Claude Code sends the startup context with every turn, and it tends to grow over time. Rules get added to CLAUDE.md after mistakes, a plugin installed for one skill brings twenty more, and a procedure you needed once stays in memory. Claude Code doesn't warn you when the total gets large.

Most of it is read from the prompt cache, so cost is usually not the issue. What it does cost is window space: a larger startup context means conversations are compacted sooner, and the instructions you care about sit among many that rarely apply.

Trimming by hand is hard because there's no easy way to tell which CLAUDE.md sections Claude needs, which skills you haven't used in a month, or which instructions you retype every session. kerf works these out from your own transcripts.

## Try It in 5 Minutes

From any repository you've used Claude Code in:

```bash
npm install -g kerf

# See startup tokens and a ranked list of suggestions
kerf

# Apply the safe fixes in one go and compare before/after
kerf --autofix
```

On a suggestion like "CLAUDE.md is large", press `i` to have Claude Code draft a fix. This needs [Claude Code](https://docs.claude.com/en/docs/claude-code) installed and logged in.

## kerf vs. Trimming by Hand

| By hand | With kerf |
|---------|-----------|
| You guess what CLAUDE.md costs | Tokens per file and per section |
| Unused skills and plugins stay installed | Ranked by last use, from your transcripts |
| You repeat the same instruction every session | Detected across sessions; one key adds it to CLAUDE.md |
| Paths and commands in CLAUDE.md go stale | Checked against the repository |
| Subagent quality is a feeling | Rework, errors and report length per agent |
| Edits are hard to review and undo | A diff before every write, and a history to undo from |

## Requirements

- Node.js 22 or later
- Claude Code. kerf reads its files in `~/.claude` and asks the `claude` command for `/context` to get real token counts. Without it, kerf falls back to offline estimates and Fix with AI is unavailable

## Quick Start

### Open a repository

```bash
cd your-repo
kerf
```

The overview shows your startup tokens by category and a list of suggestions. Press Enter on one to jump to it, then `e` to edit, `d` to trash, or `p` to disable a plugin. Every change opens a diff first and is written only when you press `y`.

There are seven tabs: Overview, Memory, Skills, Duplicates, Agents, Usage and History. Memory breaks CLAUDE.md down by heading, so you can see which sections are heavy. Usage shows tokens, turns and context compactions per day. History lists every change, and once enough sessions have passed, whether rework, corrections and compactions went down afterwards.

### Auto-fix

```bash
kerf --autofix
```

<p align="center">
  <img src="./docs/assets/autofix.png" alt="Auto-fix screen with a before and after token estimate and a list of fixes to select" width="760">
</p>

Pick from fixes that need no judgement call: removing duplicate lines, disabling unused plugins, hiding unused skills. kerf applies them as one change, recounts, and shows your startup tokens before and after. `u` undoes the whole batch.

### Fix with AI

Trimming CLAUDE.md or rewriting an agent definition needs judgement, so kerf has Claude Code (`claude -p`) draft those. Asked only to "make this CLAUDE.md shorter", a model tends to return a generic summary, so kerf also sends evidence from your last 30 days of sessions: the directories you edit most, instructions you repeat, messages where you corrected Claude, and how often the context filled up.

With that, Claude keeps what you need every session in CLAUDE.md, moves guidance for one part of the codebase into rules with `paths:` (loaded only when those files are touched), and moves status notes and history into `docs/`. Each change comes with its reason above the diff.

No API key is needed, but drafts count toward your Claude Code plan's usage and take a minute or two. Raw conversations are never sent; the evidence does include excerpts of your messages.

### Subagents (experimental)

<p align="center">
  <img src="./docs/assets/agents.png" alt="Agents tab showing runs, rework and a verdict for each subagent" width="760">
</p>

The Agents tab shows runs, time, tokens and tool errors per subagent, plus rework: how often you corrected its result or it had to be re-run. Each agent gets a verdict (remove, fix, tune or good), and you can edit or trash its definition from there.

Rework, repeated instructions and the verdict thresholds are guesses from the wording of your messages, so treat them as hints. The detail pane always shows the messages a guess was based on.

### Optional: session-start notice and CI

Both are off until you set them up.

```bash
# A one-line notice at session start, only when there's something to report
kerf hook install

# Fail CI when CLAUDE.md grows past a limit or points to files that are gone
kerf check
```

`kerf hook install` adds `kerf notify` to the SessionStart hooks in `~/.claude/settings.json`. It tells you when startup context has grown since last week, and when a change you made has enough sessions behind it to compare. The notice is shown to you only; it isn't added to Claude's context.

## How It Works

- kerf finds the same files Claude Code loads, and takes their token counts from `claude -p /context`, which costs nothing and takes a few seconds. CLAUDE.md is split by heading in proportion to an offline estimate.
- Usage, repeated instructions, corrections and subagent runs come from the transcripts Claude Code keeps in `~/.claude/projects`. Everything is computed locally.
- kerf reads Claude Code's internal files, which can change between releases. `kerf doctor` checks that everything is still readable.
- Every change is a plan: kerf builds the new file contents, shows the diff, and checks that nothing changed in between before writing. Old versions go to `~/.kerf/backups`, trashed files to `~/.kerf/trash`.

Details are in the [reference](./docs/reference.md).

## Key Commands

| Command | Description |
|---------|-------------|
| `kerf` | Open the TUI for the current repository |
| `kerf --autofix` | Pick fixes, apply them together, compare before/after |
| `kerf todo` | Print suggestions (`--json` for scripts) |
| `kerf scan` | Token breakdown (`--json`, `--estimate` to skip `/context`) |
| `kerf dupes` | Duplicate lines across memory files |
| `kerf unused` | Skills not used recently |
| `kerf agents` | Subagent performance (`--all` for every repository) |
| `kerf report` | Write startup tokens, usage, subagent verdicts and the effect of past changes to an HTML page and open it (`--format markdown`, `--out FILE`) |
| `kerf config` | Show settings in effect; `kerf config init` writes a template |
| `kerf doctor` | Check that kerf can still read Claude Code's files |
| `kerf check` | For CI and pre-commit: fail on oversized or stale memory files (`--json`, `--strict`) |
| `kerf hook install` | Show a notice at session start when something changed (`uninstall` to remove) |
| `kerf projects` | Repositories you've used Claude Code in |

## Configuration

Put settings in `~/.kerfconfig`, or in `.kerfconfig` at the root of a repository to apply them there only:

```ini
editor = nvim
lang = en

[ai]
model = claude-sonnet-5-5

[thresholds]
large_memory = 1500
rework = 0.25
```

See the [reference](./docs/reference.md#configuration) for every key.

## Docs

- [Reference](./docs/reference.md): keys, what kerf reads, how suggestions and verdicts are decided, configuration, safety and privacy

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md). Adding a language takes one JSON file.

## License

MIT
