# Contributing to kerf

Thanks for helping out. kerf is plain Node.js ES modules with no build step. The terminal UI uses [Ink](https://github.com/vadimdemedes/ink) with [htm](https://github.com/developit/htm) instead of JSX, so there is nothing to compile.

## Development

```sh
git clone <your fork>
cd kerf
npm test                 # node:test, uses a throwaway fake ~/.claude
node bin/kerf.js         # open the TUI for this repository
node bin/kerf.js scan    # plain-text report
```

Point kerf at a different Claude config with `CLAUDE_CONFIG_DIR=/path/to/.claude`, and keep its backups away from your real ones with `KERF_HOME=/tmp/kerf-dev`. Tests replace `claude` with a fake script through `KERF_CLAUDE_BIN`, so they never call Claude.

kerf reads Claude Code's internal files (transcripts, subagent records, `/context` output). When Claude Code changes one of them, run `node bin/kerf.js doctor` first: it tells you which part stopped being readable.

## Layout

| Path | |
|---|---|
| `src/discover.js` | Finds everything Claude Code loads, and when |
| `src/usage.js` | Reads session transcripts: skill / command / agent use, daily usage, compactions, your messages, files touched |
| `src/analyze.js` | Token totals, duplicate lines, unused skills, per-section sizes |
| `src/scan.js` | Runs everything for one repository, including the evidence from past sessions |
| `src/agents.js` | Subagent runs, rework detection and per-agent stats |
| `src/tuning.js` | Agent verdicts (remove / fix / tune) |
| `src/stale.js` | Paths and scripts in memory files that no longer exist |
| `src/habits.js` | Instructions and requests repeated across sessions |
| `src/todo.js` | Turns all findings into suggestions, and the ignore list |
| `src/autofix.js` | Which suggestions can be fixed without judgement |
| `src/ai.js` | Drafts judgement fixes with `claude -p` |
| `src/context.js` | Reads token counts from `claude -p /context` |
| `src/doctor.js` | `kerf doctor`: checks that Claude Code's files are still readable |
| `src/effect.js` | Before/after comparison of applied changes |
| `src/check.js` | `kerf check`: CI checks on the repository's memory files |
| `src/notify.js` | `kerf notify`: the session-start notice |
| `src/config.js` | Reads `~/.kerfconfig` and the repository's `.kerfconfig` |
| `src/actions.js` | Preview → apply → undo for every change |
| `src/cli.js` | Commands (`kerf scan`, `kerf todo`, …) |
| `src/tui/` | The terminal UI: `app.js` (state and keys), `screens.js` (tabs), `details.js` (detail panes), `overlays.js` (auto-fix, diff, help), `chrome.js` (header, tabs, footer), `lists.js` (rows per tab), `ui.js` and `shared.js` (shared components) |
| `locales/` | Translations |

## Adding a language

1. Copy `locales/en.json` to `locales/<code>.json` (e.g. `ko.json`, `pt-BR.json`).
2. Translate the values. Keep `{placeholders}` as they are.
3. Run `npm test` — it checks that every locale has exactly the same keys as `en.json`, and that every key the code uses exists.

kerf picks the language from `--lang`, `KERF_LANG`, `LC_ALL`, `LC_MESSAGES`, the macOS display language, then `LANG`.

## Changing what is discovered

Claude Code's loading rules change over time. If kerf misses or misclassifies something, please open an issue with the file layout (paths only) and the Claude Code version, or add a case to `test/helpers.js` and `test/kerf.test.js`.

## Pull requests

- Keep changes focused, and add a test when behaviour changes.
- Anything that writes to disk must go through `plan()` / `apply()` in `src/actions.js` so it gets a diff review, a conflict check and a backup.
