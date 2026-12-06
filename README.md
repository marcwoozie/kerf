# kerf

A terminal UI for seeing, and cutting down, what Claude Code loads at the start of every session.

[日本語](README.ja.md)

Every Claude Code session loads your CLAUDE.md files, rules and auto memory, plus the description of every skill, command and subagent you have installed. All of that goes out with every turn. CLAUDE.md only ever grows, and a skill you installed once and forgot about still has its description loaded every time. Count it up and it's usually more than you'd think.

kerf lists all of it and ranks what you can cut: duplicate lines, skills and plugins you never use, references to files that no longer exist. It also reads your past sessions. If you keep typing the same instruction, it suggests putting it in CLAUDE.md. If a subagent's results keep getting redone, it shows you.

Nothing is written until you've seen the diff and pressed `y`, and every change is backed up.

> A *kerf* is the width of material a saw removes when it cuts.

## Usage

Requires Node.js 22+.

```sh
npm i -g kerf
cd your-repo
kerf
```

You get a breakdown of your startup tokens and a list of suggestions. Press Enter on a suggestion to jump to it. From there, `e` edits, `d` trashes and `p` disables a plugin.

The easy fixes can go in one batch:

```sh
kerf --autofix
```

Pick from things like removing duplicate lines, disabling unused plugins and hiding unused skills. kerf applies them together and shows your startup tokens before and after. `u` undoes the whole batch.

Trimming CLAUDE.md or rewriting an agent definition is different. Someone has to decide what stays. Press `i` on one of those suggestions and your local Claude Code (`claude -p`) drafts the change. See [Fix with AI](#fix-with-ai).

### Tabs

1. **Overview**: startup tokens by category, and suggestions
2. **Memory**: CLAUDE.md, imports, rules and auto memory, with sizes per heading
3. **Skills**: skills, commands and agents with startup cost, use count and last use
4. **Duplicates**: lines repeated across files
5. **Agents**: subagent performance and a verdict for each
6. **Usage**: tokens, turns and context compactions per day
7. **History**: everything kerf changed; undo any of it

### Keys

| Key | |
|---|---|
| `↑` `↓` / `j` `k` | move |
| `←` `→` / `1`–`7` | switch tab |
| `enter` | open (on a suggestion: jump to it) |
| `e` | edit in `$EDITOR`, then review the diff |
| `d` | move to trash |
| `x` | hide a skill from the model, or show it again; on a suggestion: ignore it |
| `p` | disable the plugin a skill comes from |
| `a` / `c` | add a suggestion to CLAUDE.md / turn it into a slash command |
| `i` | draft a fix with AI |
| `F` | auto-fix |
| `f` / `/` | filter / search skills |
| `space` | select a duplicate line |
| `u` | undo a change |
| `r` / `t` / `?` / `q` | rescan / exact count / help / quit |

kerf uses `$VISUAL`, then `$EDITOR`. To use something else just for kerf, put `editor = nvim` in your [`.kerfconfig`](#configuration). For VS Code, add `--wait` so kerf knows when you're done: `code --wait`.

### Without the TUI

```sh
kerf todo           # suggestions (--json works too)
kerf scan --json    # token breakdown
kerf dupes          # duplicate lines
kerf unused         # skills you don't use
kerf agents         # subagent performance
kerf projects       # repos you've used Claude Code in
kerf config         # settings in effect
```

All commands take `--lang en|ja` and `--days N` (how long before a skill counts as unused; default 30).

## Fix with AI

Ask a model to "make this CLAUDE.md shorter" and you get a bland summary, because it has no idea what matters to you. So kerf sends evidence from your last 30 days of sessions along with the file. That covers which directories you edit most, which instructions you keep repeating, the messages where you corrected Claude, and how often the context filled up. With that, Claude keeps what you need every session in CLAUDE.md. Guidance that only matters in one part of the codebase moves into rules with `paths:`, and status notes and history move into `docs/`.

The idea is to move things to where they load only when needed, not to throw them away. Each change comes with a reason above the diff, like "moved to a rule scoped to app/**, since app/lib is where most edits happen". Read those before you press `y`.

It can also fix stale references, rewrite agent definitions and reword skill descriptions.

A few things to know:

- You need [Claude Code](https://docs.claude.com/en/docs/claude-code) installed and logged in. No API key, but it counts toward your plan's usage. Each draft takes a minute or two.
- Raw conversations are never sent, only the target file and the evidence kerf put together. That evidence does include excerpts of your own messages.
- Claude can only write the target file and new files under `.claude/rules/`, `.claude/skills/`, `.claude/commands/` and `docs/`.

## What kerf reads

| Source | Location | Loaded |
|---|---|---|
| Managed policy | `/Library/Application Support/ClaudeCode/CLAUDE.md` (macOS), `/etc/claude-code/CLAUDE.md` (Linux) | at startup (read-only) |
| User memory | `~/.claude/CLAUDE.md`, `~/.claude/rules/**/*.md` | at startup |
| Project memory | `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` in the repo and every parent directory | at startup |
| Imports | `@path/to/file` in memory files (up to 5 levels deep) | with the file that imports them |
| Rules | `.claude/rules/**/*.md` | at startup, or when a matching file is touched if `paths:` is set |
| Nested memory | `CLAUDE.md` in subdirectories | when Claude reads that directory |
| Auto memory | `~/.claude/projects/<project>/memory/MEMORY.md` (first 200 lines) | at startup |
| Skills | `~/.claude/skills`, `.claude/skills`, enabled plugins, skills synced from claude.ai | name and description at startup |
| Commands, agents | `~/.claude/{commands,agents}`, `.claude/{commands,agents}`, enabled plugins | name and description at startup |

Use counts and everything about past sessions come from `~/.claude/projects/**/*.jsonl`. Claude Code deletes sessions older than 30 days by default, so "unused" means unused in whatever history is still there.

Token counts are estimated locally from character classes: about 3.6 characters per token for ASCII, about 1.1 tokens per CJK character. For exact numbers, set `ANTHROPIC_API_KEY`, install `@anthropic-ai/sdk`, and press `t` in the TUI or run `kerf scan --exact`. That uses the count_tokens API.

## Subagent verdicts

The Agents tab shows runs, time, tokens per run and tool error rate for each agent type, plus rework. Rework is the share of runs where your next message was a correction ("no, that's wrong", "redo it"), or where the same agent got launched again before you said anything. It's a guess based on wording, so the detail pane shows what you actually said.

<details>
<summary>How the verdicts work</summary>

Agents with fewer than 3 runs aren't judged.

| Verdict | When |
|---|---|
| remove | Defined but unused for 30 days, or a median of 2 or fewer tool calls per run (cheaper to do in the main session) |
| fix | Rework of 25% or more, under 80% completed, or 10% or more tool errors |
| tune | Reports average 8,000+ characters, or peak context averages 150k+ tokens |

These thresholds are educated guesses. If they don't fit how you work, please open an issue.

</details>

## Safety and privacy

- kerf writes only after you review the diff and press `y`, and stops if the file changed in the meantime.
- Old versions go to `~/.kerf/backups/`, and trashed files go to `~/.kerf/trash/`. Restore either from the History tab.
- Plugin skills and skills synced from claude.ai are read-only, since an update or sync would put them back. Disable the plugin instead.
- kerf only sends data out when you use exact counting (count_tokens API) or Fix with AI (`claude -p`). Everything else runs locally and is cached in `~/.kerf/cache`.

## Configuration

Put settings you'd otherwise repeat in a `.kerfconfig`. `~/.kerfconfig` applies everywhere; a `.kerfconfig` at the root of a repo applies to that repo only and wins over the global one.

```ini
editor = nvim
lang = en
days = 30

[ai]
model = claude-sonnet-5-5   # model for Fix with AI

[thresholds]
large_memory = 1500         # CLAUDE.md files above this many tokens count as large
rework = 0.25               # agents with at least this much rework are marked "fix"
```

`kerf config init` writes a commented template (add `--project` for the repo one). `kerf config` shows the values in effect. The template lists every threshold.

Command-line flags and environment variables override the file.

## Environment variables

| Variable | |
|---|---|
| `CLAUDE_CONFIG_DIR` | Claude Code config directory (default `~/.claude`) |
| `KERF_HOME` | where kerf keeps its cache, backups and history (default `~/.kerf`) |
| `KERF_LANG` | UI language. Defaults to the macOS display language, then `LANG` |
| `KERF_EDITOR` | editor for kerf. Defaults to `editor` in `.kerfconfig`, then `$VISUAL`, `$EDITOR`, `vi` |
| `NO_COLOR` | turn off colors |

## Contributing

Bug reports and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). Adding a language takes one JSON file.

## License

MIT
