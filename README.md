# Lune Memory

[![npm version](https://img.shields.io/npm/v/@lune_99/lune-memory.svg)](https://www.npmjs.com/package/@lune_99/lune-memory) [![npm downloads](https://img.shields.io/npm/dw/@lune_99/lune-memory.svg)](https://www.npmjs.com/package/@lune_99/lune-memory) [![license](https://img.shields.io/npm/l/@lune_99/lune-memory.svg)](LICENSE)

**One project memory for [Pi](https://pi.dev), Claude Code, Codex and Antigravity, kept current by
background Dreaming.**

Lune Memory reads the session files of your coding agents and keeps one memory for each project.
A local daemon imports new sessions and indexes every event. When a session is
idle, a Dreaming pass reads what changed and updates the project wiki, the working state of each
branch and your preferences. Each new session starts with a short summary of that memory, and the
agent can search all earlier sessions through MCP.

## Quick start

Requires Node.js **22.19.0 or newer** and an API key for a model that
[pi-ai](https://www.npmjs.com/package/@earendil-works/pi-ai) supports, or for an endpoint of your
own that speaks the OpenAI or Anthropic protocol.

```bash
npm install -g @lune_99/lune-memory
lune-memory setup claude --install-hook
lune-memory setup codex --install-hook
lune-memory setup antigravity --install-hook
lune-memory setup pi
lune-memory web
```

npm installs pi-ai with the package. Each `setup` command turns on import for one harness and prints the command that adds the MCP
server, for example `claude mcp add --scope user lune-memory -- …`. Run that command once. For
Antigravity it is `agy mcp add lune-memory -- …`. For Pi, run the printed `pi install` command
instead; the Pi extension gives the same tools and the session summary.

Antigravity here means the `agy` command line. Its sessions come from
`~/.gemini/antigravity-cli/brain`, and the hook goes into `~/.gemini/config/hooks.json`. The
Antigravity IDE keeps its sessions in `~/.gemini/antigravity/brain` instead. Point import at that
folder with `lune-memory setup antigravity --root ~/.gemini/antigravity/brain`; the adapter is
checked only against the layout of the command line.

`lune-memory web` (or `lune-memory settings`) opens the local web console in your browser. Select
the Dreaming model and add its API key there, and inspect memory items, wiki relationships and
pipeline state. Without a model, import and search work, but no Dreaming pass runs.

## What it does

- **Share memory across harnesses.** Sessions from Pi, Claude Code, Codex and Antigravity in the same
  repository go to one project. Clones with the same remote and Git worktrees share it too.
- **Start each session with context.** L1 lists up to 10 recently updated preferences and working
  states. The startup text fits within 200 lines and 25 KiB and links to the project wiki and notes.
  Entries share scope headings. Use the title or, for ambiguous titles, the short ID to find a
  note in its index. If the preview omits any eligible entry, L1 also links to the complete list.
- **Search every earlier session.** `transcript_search` finds events in all imported sessions
  with full-text search, with filters for project, harness, session and time.
- **Keep notes during the work.** Use `note_write` for a requirement, correction or decision
  that should guide another session. Dreaming checks the note against the original evidence.
  Routine work remains available through transcript search.
- **Dream in the background.** After a session is idle for 6 hours, an Analyzer reads its new
  events and an Organizer updates the project memory. Every change cites its evidence and every
  pass can be reverted.
- **Leave AGENTS.md and CLAUDE.md to you.** Dreaming reads the instruction files that every
  session of a project loads, global files such as `~/.claude/CLAUDE.md` included, and keeps only
  what they do not say. When a file changes, it retires the items that the changed lines repeat or
  replace. When an agent reads or edits a file that its own harness loads, global files included,
  Dreaming takes the call as context, not evidence.
- **Know what is stored.** Import and note writes keep the text as it is, with no redaction for
  now. Keys and tokens in a session reach the database, the Markdown views and the Dreaming
  model. The shared instruction files of each project, global files included, reach the Dreaming
  model too. A setting that turns redaction on is planned.
- **Stay local.** The daemon listens on loopback only, with a random token. All data stays in
  `~/.lune-memory`.

## Memory layers

| Layer | Content                                         | How the agent gets it                      |
| ----- | ----------------------------------------------- | ------------------------------------------ |
| L1    | Recent preferences and working states           | Injected at session start                  |
| L2    | Project wiki: an index and topic pages          | Linked from L1; Markdown files in `views/` |
| L3    | Notes, decisions, lessons, facts and open items | `note_write`, Markdown files in `views/`   |
| L4    | Transcripts of every imported session           | `transcript_search`, Markdown in `views/`  |

The SQLite database is the source of truth. The `views` folder is a read-only Markdown projection
that each change rebuilds. Earlier generations stay for restore.

## Dreaming

Dreaming uses the following stages when there is work for them.

1. **Eligibility.** Sessions with unprocessed events that were idle for `idleHours` take part, up
   to `maxSessionsPerPass`. When first discovered, a session older than `historyDays` goes to
   L4 only. Later additions are eligible for analysis.
2. **Analyzer.** One model call for each session extracts decisions, lessons, preferences, the
   working state and open items, each with the events that support it.
3. **Organizer and global pass.** The Organizer reconciles useful findings with project notes
   and branch state. An explicitly empty analysis can finish without an Organizer call. The
   global pass handles preferences that apply across projects.
4. **Project Index and Wiki.** The synthesis pass can build a topic page when combining sources
   from several sessions helps answer a project question. The index links the pages in reading
   order. L1 can show the first links that fit alongside preferences and current work. A project
   can have an index and no topic pages.

The Analyzer and the Organizer also see the instruction files that every session of the project
loads, such as `AGENTS.md`, `CLAUDE.md` and `~/.claude/CLAUDE.md`, and do not record what these
files say. When a file changes, an instruction check after the Organizer compares the project
items with the changed lines. It retires an item that a changed line states, and an item that a
changed line contradicts when the item is older than the change. See
[Instruction files](docs/reference.md#instruction-files).

The daemon scans every 10 minutes. `lune-memory dream` starts a pass at once, and `--force`
ignores the idle time. `lune-memory runs` lists passes and `lune-memory revert <run>` undoes one.

## MCP tools

| Tool                | Purpose                                                                 |
| ------------------- | ----------------------------------------------------------------------- |
| `transcript_search` | Search earlier sessions of this project or of all projects              |
| `note_write`        | Save a note, decision, lesson, fact, open item, reference or preference |
| `note_update`       | Change a note that this session wrote                                   |
| `note_retract`      | Withdraw a note that this session wrote                                 |
| `memory_location`   | Show the project of a folder and where its Markdown views are           |

`lune-memory mcp` runs the MCP server over stdio. In Pi the extension registers the same tools and
fills in the session and folder.

## Web console and settings

`lune-memory web [--view <section>] [--project <id>] [--print]` (and the compatible alias
`lune-memory settings`) starts the daemon if necessary and opens the local web console. Memory
observation in the console is strictly read-only; SQLite remains the single source of truth. On the
page you can:

- browse L1 startup context previews with line/byte/entry budget meters, L2 project indexes and wiki
  pages, and L3 items with Markdown rendering, outgoing links, backlinks, L4 evidence citations and
  revision diffs
- explore an interactive force-directed relationship graph of wiki pages, memory items, project
  exceptions, unresolved links and session evidence, plus an embedded local graph per item
- inspect memory state diagnostics: item status/kind/trust/origin counts, Dreaming eligibility queue
  with idle timers, Git branch lifecycle, shared instruction file drift, global promotions and
  Markdown projection generations
- search L4 transcripts, inspect session event streams with reverse memory citations, and diff items
  changed by any Dreaming run
- configure harness imports, the Dreaming model picker, provider API keys, custom endpoints,
  projects, manual passes, reverts and forgets

The same settings are in `~/.lune-memory/config.json` and in `lune-memory config get|set`.

See the [reference](docs/reference.md) for every config key, CLI command, MCP argument, API route
and storage path.

## Development

From the repository root:

```bash
npm ci
npm run build
npm test --workspace=@lune_99/lune-memory
npm run typecheck --workspace=@lune_99/lune-memory
npm run check
```

Set `HOME`, `LUNE_MEMORY_HOME`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME` to temporary folders to try
the CLI without your real sessions. Antigravity has no variable of its own; it lives under `HOME`.

## License

MIT
