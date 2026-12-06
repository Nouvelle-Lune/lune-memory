# Lune Memory

[![npm version](https://img.shields.io/npm/v/@lune_99/lune-memory.svg)](https://www.npmjs.com/package/@lune_99/lune-memory) [![npm downloads](https://img.shields.io/npm/dw/@lune_99/lune-memory.svg)](https://www.npmjs.com/package/@lune_99/lune-memory) [![license](https://img.shields.io/npm/l/@lune_99/lune-memory.svg)](LICENSE)

**One evidence-backed project memory for [Pi](https://pi.dev), Claude Code, Codex, and Antigravity — kept current by background Dreaming.**

Lune Memory turns local session transcripts into a layered SQLite + Markdown memory per repository, with zero vector database and zero cloud lock-in. See the [technical report](docs/technical-report.md) for the design deep dive and the [reference guide](docs/reference.md) for every flag, tool, and API route.

## Benchmarks

Lune Memory outperforms both general-purpose memory systems and no-memory agents across coding memory benchmarks by filtering noisy debris and enforcing provenance:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/lune-memory-benchmark-comparison-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/lune-memory-benchmark-comparison-light.png" />
  <img alt="Lune Memory coding memory benchmarks" src="docs/assets/lune-memory-benchmark-comparison-light.png" />
</picture>

### Live A/B recall across real repositories

Across 5 paired recall tasks in 3 production repositories (zero memory hints, 0 control leaks), cross-project lookups cut token usage by up to **95%** while same-project recall surfaces decisions absent from `git log`:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/lune-memory-live-ab-recall-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/lune-memory-live-ab-recall-light.png" />
  <img alt="Lune Memory five-task live A/B recall study" src="docs/assets/lune-memory-live-ab-recall-light.png" />
</picture>

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/lune-memory-architecture-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/lune-memory-architecture-light.png" />
  <img alt="Lune Memory four-layer progressive disclosure and background Dreaming architecture" src="docs/assets/lune-memory-architecture-light.png" />
</picture>

- **Cross-harness and Git-native:** Clones sharing a remote and Git worktrees share one project memory; `working_state` stays scoped per branch and promotes or retires automatically on branch merge or deletion.
- **Coexists with `AGENTS.md` and `CLAUDE.md`:** Dreaming reads shared repository and global instruction files, omits what they already state, and retires items superseded by new edits.
- **CLI and manual control:** Run `lune-memory search` for direct FTS5 transcript lookup, `lune-memory dream [--force]` to trigger consolidation immediately, or `lune-memory revert <run>` to roll back any pass.
- **Local-first storage:** Everything stays under `~/.lune-memory` behind a loopback-only daemon with a random token. Imports are stored unredacted and sent with shared instruction files only to your configured Dreaming model (see [Privacy](docs/reference.md#privacy)).

## Quick start

Requires Node.js **22.19.0 or newer** and an API key for a [pi-ai](https://www.npmjs.com/package/@earendil-works/pi-ai)-supported model or custom OpenAI/Anthropic endpoint.

```bash
npm install -g @lune_99/lune-memory
lune-memory setup claude --install-hook
lune-memory setup codex --install-hook
lune-memory setup antigravity --install-hook
lune-memory setup pi
lune-memory web
```

- Each `setup` command enables session import and prints the MCP registration command (e.g. `claude mcp add` or `agy mcp add`); for Pi, run the printed `pi install` command to load the extension tools and static L1 prompt.
- For Antigravity IDE (`~/.gemini/antigravity/brain`) instead of the `agy` CLI (`~/.gemini/antigravity-cli/brain`), pass `--root ~/.gemini/antigravity/brain` (checked primarily against the CLI layout).
- Use `lune-memory web` (or `lune-memory settings`) to configure your Dreaming model and API key, explore the read-only Wiki/L3/graph inspector, and inspect run diffs.

## MCP tools

| Tool              | Purpose                                                                              |
| ----------------- | ------------------------------------------------------------------------------------ |
| `note_write`      | Save a provisional note, decision, lesson, fact, open item, reference, or preference |
| `note_update`     | Update a provisional note written in this session                                    |
| `note_retract`    | Withdraw a provisional note written in this session                                  |
| `memory_location` | Resolve a directory's project ID and Markdown view paths                             |

Run `lune-memory mcp` for stdio MCP transport; Pi registers the same tools natively with session and `cwd` populated automatically.

## Development

```bash
npm ci
npm run build
npm test
npm run typecheck
npm run check
```

Set `HOME`, `LUNE_MEMORY_HOME`, `CLAUDE_CONFIG_DIR`, and `CODEX_HOME` to temporary directories to test against isolated sessions. See the [reference guide](docs/reference.md) for all configuration keys, CLI subcommands, and API endpoints.

## License

MIT
