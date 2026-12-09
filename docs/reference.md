# Reference

[Back to README](../README.md) | [日本語](./reference.ja.md)

- [Keys](#keys)
- [What kerf reads](#what-kerf-reads)
- [How suggestions are chosen](#how-suggestions-are-chosen)
- [Subagent verdicts](#subagent-verdicts)
- [Before and after](#before-and-after)
- [What auto-fix can do](#what-auto-fix-can-do)
- [Fix with AI](#fix-with-ai)
- [Session-start notice](#session-start-notice)
- [kerf check](#kerf-check)
- [Configuration](#configuration)
- [Environment variables](#environment-variables)
- [Safety and privacy](#safety-and-privacy)

## Keys

| Key | |
|---|---|
| `↑` `↓` / `j` `k` | move |
| `←` `→` / `1`–`7` | switch tab |
| `enter` | open; on a suggestion, jump to it |
| `e` | edit in your editor, then review the diff |
| `d` | move to trash |
| `x` | hide a skill from the model, or show it again (`disable-model-invocation: true`); on a suggestion, ignore it |
| `p` | disable the plugin a skill comes from |
| `a` / `c` | add a suggestion to CLAUDE.md / turn it into a slash command; you edit the draft first |
| `i` | draft a fix with AI |
| `F` | open auto-fix |
| `f` / `/` | filter / search skills |
| `space` | select a duplicate line; in auto-fix, toggle a fix |
| `a` | Agents tab: this repository or all repositories |
| `u` | undo a change |
| `y` / `n` | write / cancel on the review screen |
| `r` / `?` / `q` | rescan / help / quit |

The editor is `KERF_EDITOR`, then `editor` in `.kerfconfig`, then `$VISUAL`, then `$EDITOR`, then `vi`. For VS Code, use `code --wait` so kerf knows when you're done.

## What kerf reads

| Source | Location | Loaded |
|---|---|---|
| Managed policy | `/Library/Application Support/ClaudeCode/CLAUDE.md` (macOS), `/etc/claude-code/CLAUDE.md` (Linux) | at startup (read-only) |
| User memory | `~/.claude/CLAUDE.md`, `~/.claude/rules/**/*.md` | at startup |
| Project memory | `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` in the repository and every parent directory | at startup |
| Imports | `@path/to/file` in memory files (up to 5 levels deep) | with the file that imports them |
| Rules | `.claude/rules/**/*.md` | at startup, or when a matching file is touched if `paths:` is set |
| Nested memory | `CLAUDE.md` in subdirectories | when Claude reads that directory |
| Auto memory | `~/.claude/projects/<project>/memory/MEMORY.md` (first 200 lines) | at startup |
| Skills | `~/.claude/skills`, `.claude/skills`, enabled plugins, skills and plugins synced from claude.ai | name and description at startup |
| Commands, agents | `~/.claude/{commands,agents}`, `.claude/{commands,agents}`, enabled plugins | name and description at startup |

Use counts, daily usage, repeated instructions, corrections, the directories you work in and subagent runs all come from the transcripts in `~/.claude/projects/**/*.jsonl`. Claude Code deletes sessions older than 30 days by default, so "unused" means unused in whatever history is still there.

Token counts come from `claude -p /context`, the same numbers `/context` shows inside Claude Code. It doesn't call a model, so it's free and takes a few seconds. Claude Code's built-in skills are counted too, as a fixed amount you can't change. Per-heading sizes inside CLAUDE.md are split in proportion to an offline estimate.

Without the `claude` command, or with `--estimate` / `measure = estimate`, kerf estimates offline from character classes: about 3.6 characters per token for ASCII, about 1.1 tokens per CJK character. The estimate can be off by 15% or more, and much more for skills synced from claude.ai.

kerf reads Claude Code's internal files, which can change between releases. Run `kerf doctor` to check that `/context`, transcripts and subagent records are still readable, and that kerf finds everything `/context` lists.

## How suggestions are chosen

| Suggestion | When | Level |
|---|---|---|
| CLAUDE.md is large | A memory file, import or rule loaded at startup is at least `large_memory` (default 1,500) tokens and writable | tune |
| Cut off | MEMORY.md is longer than 200 lines | check |
| Duplicate lines | The same line, or lines at least 82% alike, appear in more than one file. Short lines, short headings and table rules are ignored | cut |
| Unused skill | Never used in the history kerf can see, or last used more than `days` (default 30) days ago | cut |
| Unused plugin | Cut if none of its skills are used, tune if only some are | cut / tune |
| Unused claude.ai skills | Unused, but kerf can't change them | check |
| Loaded twice | A skill with the same name loads from two or more places | cut |
| Missing paths or scripts | A path, or a `make` / `npm run` script, in a memory file doesn't exist in the repository | fix |
| Repeated instruction | Said in at least `habit_sessions` (default 3) sessions. If you say it in other repositories too, it's suggested for `~/.claude/CLAUDE.md` | tune |
| Repeated request | The same task asked for in at least `habit_sessions` sessions; a candidate for a slash command | tune |
| Skill asked for but not used | You keep asking for a task that has a matching skill, but the skill is rarely called | fix |
| Context filled up | The conversation was auto-compacted 3 or more times in the period | check |
| Subagents | Agents whose verdict is remove, fix or tune (below) | per verdict |

Suggestions are sorted by how many tokens they save; ones without a number come last. "Could cut" on the overview is the total of the suggestions at the cut level.

## Subagent verdicts

kerf reads each subagent's own transcript (`~/.claude/projects/<project>/<session>/subagents/agent-*.jsonl`) and the result returned to the parent session.

| Metric | Meaning |
|---|---|
| Runs, completed | How often the agent ran, and the share that finished normally |
| Time p50 / p90 | Wall-clock time per run (median and 90th percentile) |
| Tokens / run | Sum over every API call in a run, cache reads included |
| Peak context | The largest input sent in a single call |
| Start cost | Input of the first call: system prompt, definition and task, paid on every run |
| Report | Length of the report returned to the main session; long reports crowd its context |
| Tool errors | Share of tool results that were errors |
| Rework | Share of runs where your next message was a correction ("no, that's wrong", "redo it") or the same agent was launched again before you said anything. It's a guess based on wording, so the detail pane shows what you actually said |

Agents with fewer than 3 runs aren't judged.

| Verdict | When | Config keys |
|---|---|---|
| remove | Defined but unused, or a median of 2 or fewer tool calls per run | `trivial_tool_calls` |
| fix | Rework of 25% or more, under 80% completed, or 10% or more tool errors | `rework`, `success`, `tool_errors` |
| tune | Reports average 8,000+ characters, or peak context averages 150k+ tokens | `report_chars`, `peak_context` |

`fork` inherits the parent's context, so it isn't judged on context size.

## Before and after

The History tab compares each change with what happened afterwards. kerf splits your transcripts at the time of the change and compares the 14 days before with up to 14 days after, as rates, so the two periods don't need to be the same length.

| Changed | Compared |
|---|---|
| A subagent definition | That agent's runs: rework, completion, report length and tokens per run |
| CLAUDE.md, rules or memory | Sessions in that repository: corrections and auto-compactions per session |

Nothing is judged until there are 3 runs or 3 sessions after the change; until then the row says "waiting". A rate counts as changed when it moves by more than 5 points; other numbers when they move by 10% or more (and, per session, by more than 0.1). Other work done in the same period also affects the numbers, so read the result as a rough indication. Undone changes and trashed agents aren't compared.

## What auto-fix can do

| Fix | What it does | Selected by default |
|---|---|---|
| remove dupes | Keep the first line of each group, remove later copies in writable files | yes |
| disable plugin | Disable a plugin none of whose skills are used | yes |
| hide skill | Set `disable-model-invocation: true` on an unused skill. Nothing is deleted and `/name` still works | yes |
| hide copies | Hide the writable copy of a skill that loads twice | yes |
| trash agent | Move an unused agent definition to the trash | no |
| add to CLAUDE.md | Add a repeated instruction | no |
| AI | The Fix with AI targets below. Takes time and plan usage | no |

A skill you keep asking for that never gets called is not hidden even when unused. Its description is what needs fixing.

## Fix with AI

Press `i` on a suggestion, or select an AI entry in auto-fix, and kerf has `claude -p` draft the change. It works on:

- trimming a large CLAUDE.md or other memory file
- fixing missing paths and scripts
- rewriting an agent definition marked fix or tune
- rewording the description of a skill you ask for but that never gets called

Claude gets the target file plus evidence kerf collected from your last 30 days of sessions. Raw conversations are never sent.

- the directories Claude reads and edits most, with counts
- instructions and requests you repeat (and a note not to add ones you also say in other repositories)
- excerpts of messages where you corrected Claude (with a note to ignore one-off feedback and keep only lasting preferences)
- how often the context filled up
- for agents: the tasks it was given, its diagnosis, and what you said right after its results

`claude -p` runs in an empty directory, with no tools, and without saving the session, so it never shows up in the transcripts kerf reads.

Claude can only write the target file and new files under `.claude/rules/`, `.claude/skills/`, `.claude/commands/` and `docs/`. Drafts that try to overwrite other files or empty a file are rejected.

## Session-start notice

`kerf hook install` adds this to `~/.claude/settings.json` (with absolute paths to node and kerf, so it keeps working when your PATH differs):

```json
{ "hooks": { "SessionStart": [{ "matcher": "startup", "hooks": [{ "type": "command", "command": "\"/path/to/node\" \"/path/to/kerf/bin/kerf.js\" notify", "timeout": 10 }] }] } }
```

Like any other change, you see the diff first, the old file is backed up, and the change shows up in the History tab. `kerf hook uninstall` removes only kerf's entry and leaves your other hooks alone. Reinstall after switching Node versions.

`kerf notify` prints nothing unless there's something to report:

- Startup context grew by `notify.min_increase` (default 1,000) tokens or more since the last record at least a week old. The files are counted offline, which takes well under a second, and the notice is shown once until the context grows again.
- A change you applied has enough runs or sessions after it to compare (see [Before and after](#before-and-after)). Reading transcripts is slow, so a detached `kerf notify --refresh` does that at most every 6 hours and the result shows up at the next session start.

The notice is returned as `systemMessage`, which Claude Code shows to you without adding it to Claude's context. Records are kept in `~/.kerf/notify.json`.

## kerf check

`kerf check` looks only at the repository's own memory files, counts tokens offline, and needs neither transcripts nor the `claude` command, so it also runs in CI.

| Check | Level |
|---|---|
| A file loaded at startup is over `check.max_tokens` | error |
| Without `check.max_tokens`: a file is over `thresholds.large_memory`, as a hint | warning |
| All of them together are over `check.max_total` (off by default) | error |
| A path, or a `make` / `npm run` script, that doesn't exist | error |
| The same line in more than one memory file | warning (error with `--strict`) |

It exits with 1 on errors. Inside GitHub Actions it also prints annotations, so problems show up on the lines of the pull request.

```yaml
# .github/workflows/kerf.yml
on: pull_request
jobs:
  kerf:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npx kerf check
```

```sh
# .git/hooks/pre-commit
npx kerf check || exit 1
```

Put the limits in the repository's `.kerfconfig` so everyone uses the same ones. Token counts are estimates, so leave some room.

## kerf report

`kerf report` writes what the TUI shows across several tabs to one page you can keep or share:

- Startup tokens by category, the heaviest items, and CLAUDE.md files split by heading
- Tokens per day over the period, with dots on days that had context compactions and a numbered line on days you changed something with kerf
- Subagent tuning: runs, completion, rework, tool errors, time, tokens and report length per agent, with the verdict, the reasons and what to change
- Changes made in this repository, each with its before/after comparison (see [Before and after](#before-and-after))

```sh
kerf report                          # HTML in ~/.kerf/reports/<repo>-<date>.html, opened in the browser
kerf report --out report.html --no-open
kerf report --format markdown        # Markdown to stdout
kerf report --format markdown --out kerf.md
```

The HTML is a single file with no external requests; charts are inline SVG and follow the system's light or dark mode. `--days N` and `--estimate` work as with `kerf scan`. The report contains file paths, agent names and CLAUDE.md headings, but no other file contents and none of your messages.

## Configuration

Settings live in `.kerfconfig`. `~/.kerfconfig` applies everywhere; a `.kerfconfig` at the root of a repository applies to that repository and wins over the global one. `kerf config init` writes a commented template (`--project` for the repository one), and `kerf config` shows the values in effect.

```ini
editor = nvim
lang = en
days = 30
measure = claude

[ai]
model = claude-sonnet-5-5

[thresholds]
large_memory = 1500
habit_sessions = 3
trivial_tool_calls = 2
rework = 0.25
success = 0.8
tool_errors = 0.1
report_chars = 8000
peak_context = 150000

[notify]
min_increase = 1000

[check]
max_tokens = 1500
max_total = 4000
```

| Key | Default | |
|---|---|---|
| `editor` | — | editor opened by `e` |
| `lang` | — | UI language (`en` / `ja`). Defaults to the macOS display language, then `LANG` |
| `days` | 30 | a skill unused for this many days counts as unused |
| `measure` | `claude` | `claude`: take token counts from `claude -p /context`; `estimate`: offline estimates only |
| `ai.model` | — | model passed to `claude -p` for Fix with AI. Defaults to your Claude Code setting |
| `thresholds.large_memory` | 1500 | memory files with at least this many tokens count as large |
| `thresholds.habit_sessions` | 3 | sessions an instruction must repeat in to count |
| `thresholds.trivial_tool_calls` | 2 | agents: median tool calls at or below this mean remove |
| `thresholds.rework` | 0.25 | agents: rework at or above this means fix |
| `thresholds.success` | 0.8 | agents: completion below this means fix |
| `thresholds.tool_errors` | 0.1 | agents: tool errors at or above this mean fix |
| `thresholds.report_chars` | 8000 | agents: average report length at or above this means tune |
| `thresholds.peak_context` | 150000 | agents: average peak context at or above this means tune |
| `notify.min_increase` | 1000 | session-start notice: growth in startup tokens worth telling you about |
| `check.max_tokens` | — | `kerf check`: limit per file loaded at startup. Unset, files over `thresholds.large_memory` are only warned about |
| `check.max_total` | — | `kerf check`: limit for all of them together. Off by default |

Command-line flags win, then environment variables, then the repository's `.kerfconfig`, then `~/.kerfconfig`, then the defaults.

## Environment variables

| Variable | |
|---|---|
| `CLAUDE_CONFIG_DIR` | Claude Code config directory (default `~/.claude`) |
| `KERF_HOME` | where kerf keeps its cache, backups and history (default `~/.kerf`) |
| `KERF_LANG` | UI language |
| `KERF_EDITOR` | editor for kerf |
| `NO_COLOR` | turn off colors |

## Safety and privacy

- kerf writes only after you review the diff and press `y`, and stops if the file changed in the meantime.
- Old versions go to `~/.kerf/backups/` and trashed files to `~/.kerf/trash/`. Restore either from the History tab; an auto-fix batch is undone as one change.
- Plugin skills and skills synced from claude.ai are read-only, since an update or sync would put them back. Disable the plugin instead.
- Ignored suggestions are stored in `~/.kerf/ignore.json`, and the change history in `~/.kerf/history.jsonl`.
- kerf sends data out only for Fix with AI. Measuring with `claude -p /context` runs locally and doesn't call a model.
  - Fix with AI: the target file and the evidence, including excerpts of your messages, go to Anthropic through `claude -p`. This is the same as any other Claude Code use.
