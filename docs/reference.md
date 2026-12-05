# Lune Memory reference

[Back to the README](../README.md)

## Storage

All data is in one folder. `LUNE_MEMORY_HOME` sets it; the default is `~/.lune-memory`. Every
command accepts `--home <dir>` too.

| Path                                      | Content                                                        |
| ----------------------------------------- | -------------------------------------------------------------- |
| `memory.db`                               | SQLite database in WAL mode, the source of truth               |
| `config.json`                             | Settings, mode 0600                                            |
| `credentials.json`                        | Provider API keys, mode 0600                                   |
| `models.json`                             | Custom providers and their models, in the format of Pi         |
| `daemon.json`                             | Address, token and process id of the running daemon, mode 0600 |
| `daemon.lock`                             | Lock that keeps one daemon for each memory folder              |
| `logs/daemon.log`                         | Daemon log, rotated at 5 MB                                    |
| `transcripts/<project>/<harness>/<id>.md` | Transcript of each session; `_unassigned` outside a project    |
| `views`                                   | Symlink to the current Markdown generation                     |
| `.generations/`                           | Markdown generations; `generations` of them stay               |
| `projection.lock`                         | Lock that lets one process write a generation at a time        |

A Markdown generation has this layout:

```text
views/
  README.md                         What the views contain
  projects/<project>/index.md       Project index and working state
  projects/<project>/wiki/          Topic pages of the project wiki (L2)
  projects/<project>/notes/         Notes, decisions and lessons (L3)
  projects/<project>/transcripts/   Links to the session transcripts (L4)
  global/index.md                   Global preferences
  global/notes/                     Global notes
```

The views are read-only. Each change to the database writes a new generation and moves the
`views` link. `lune-memory regenerate` writes one from the database at any time.

When a view write fails, the change stays in the database and the views are out of date. `status`
shows `Views out of date` with the error. A note, `revert` and `forget` report the error too, so
the caller does not repeat a change that is already saved. The daemon writes the views again after
each scheduled import, and `regenerate` writes them at once.

## Configuration

`config.json` holds the settings. The settings page, `lune-memory config set` and `PUT
/api/config` change it. An invalid value falls back to its default.

| Key                                  | Default                           | Meaning                                                                                                              |
| ------------------------------------ | --------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `harnesses.pi.enabled`               | `false`                           | Import Pi sessions                                                                                                   |
| `harnesses.pi.root`                  | `~/.pi/agent/sessions`            | Folder with Pi session files                                                                                         |
| `harnesses.claude.enabled`           | `false`                           | Import Claude Code sessions                                                                                          |
| `harnesses.claude.root`              | `~/.claude/projects`              | Folder with Claude Code sessions; follows `CLAUDE_CONFIG_DIR`                                                        |
| `harnesses.codex.enabled`            | `false`                           | Import Codex sessions                                                                                                |
| `harnesses.codex.root`               | `~/.codex/sessions`               | Folder with Codex sessions; follows `CODEX_HOME`                                                                     |
| `harnesses.antigravity.enabled`      | `false`                           | Import Antigravity sessions                                                                                          |
| `harnesses.antigravity.root`         | `~/.gemini/antigravity-cli/brain` | Folder with Antigravity conversation folders; the IDE uses `~/.gemini/antigravity/brain`                             |
| `importSeconds`                      | `60`                              | Seconds between imports in the daemon, at least 5                                                                    |
| `autoStart`                          | `true`                            | Start the daemon when a hook, the MCP server or Pi needs it                                                          |
| `retentionDays`                      | `0`                               | Days to keep imported sessions; 0 keeps everything                                                                   |
| `generations`                        | `3`                               | Markdown generations to keep, 1 to 20                                                                                |
| `dreaming.enabled`                   | `true`                            | Run scheduled passes; a manual pass runs in any case                                                                 |
| `dreaming.model`                     | `null`                            | Default model as `provider/id` for the Session Analyzer and any stage without an override                            |
| `dreaming.thinking`                  | `low`                             | Default thinking level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), clamped to the resolved model    |
| `dreaming.stages.organizer.model`    | `null`                            | Optional `provider/id` override for Project Organizer and instruction-file checks (`null` inherits `dreaming.model`) |
| `dreaming.stages.organizer.thinking` | `null`                            | Optional thinking override for Project Organizer (`null` inherits `dreaming.thinking`)                               |
| `dreaming.stages.global.model`       | `null`                            | Optional `provider/id` override for the Global Pass (`null` inherits `dreaming.model`)                               |
| `dreaming.stages.global.thinking`    | `null`                            | Optional thinking override for the Global Pass (`null` inherits `dreaming.thinking`)                                 |
| `dreaming.stages.synthesis.model`    | `null`                            | Optional `provider/id` override for L2 Wiki and Project Index synthesis (`null` inherits `dreaming.model`)           |
| `dreaming.stages.synthesis.thinking` | `null`                            | Optional thinking override for L2 synthesis (`null` inherits `dreaming.thinking`)                                    |
| `dreaming.idleHours`                 | `6`                               | Idle time after the last change before a session takes part                                                          |
| `dreaming.maxSessionsPerPass`        | `8`                               | Sessions (and total Analyzer windows) in one pass, 1 to 100                                                          |
| `dreaming.maxCharsPerSession`        | `80000`                           | Event characters per Analyzer window of one session, at least 1000                                                   |
| `dreaming.maxWindowsPerSession`      | `4`                               | Consecutive Analyzer windows batched per long session before one Organizer commit, 1 to 16                           |
| `dreaming.maxAttempts`               | `3`                               | Failed passes for one session revision or failed global passes in a row before Dreaming waits for a change, 1 to 100 |
| `dreaming.concurrency`               | `3`                               | Analyzer calls at the same time, 1 to 16                                                                             |
| `dreaming.scanMinutes`               | `10`                              | Minutes between scheduled scans, at least 1                                                                          |
| `dreaming.historyDays`               | `30`                              | On first import of each session, older history goes to L4 only                                                       |
| `dreaming.maxRetries`                | `2`                               | Provider retries for one model call, 0 to 10                                                                         |

A `~` at the start of a harness root expands to the home folder. A change to `importSeconds` or
`scanMinutes` resets the daemon timers at once.

### Models and keys

Dreaming calls models through [pi-ai](https://www.npmjs.com/package/@earendil-works/pi-ai). The
model is a provider and model id, for example `anthropic/claude-sonnet-4-5`. The id of a model
can hold slashes, so `magpie/codex/gpt-6.1-sol` is the model `codex/gpt-6.1-sol` of the provider
`magpie`. `dreaming.model` and `dreaming.thinking` set the default for the Session Analyzer and any
stage without an override; `dreaming.stages.organizer`, `dreaming.stages.global` and
`dreaming.stages.synthesis` can each override the model and thinking level independently. An
unknown or unconfigured `provider/id` override fails its stage instead of falling back to
`dreaming.model` (syntactically invalid config values normalize to `null` on load or save, like
other keys in `config.json`). Each
model call clamps the requested thinking level to the levels the resolved model supports (models
without configurable reasoning levels clamp to `off`), and `GET /api/providers`, `GET /api/status`,
`lune-memory status` and the settings page surface both supported levels and any clamping. The
settings page lists the providers and models that pi-ai knows, and those of `models.json`. Its model
picker has a search box and one list of models for each provider.

A key in `credentials.json` has priority over the environment variable of the provider, for example
`ANTHROPIC_API_KEY`. `lune-memory credential list` and `GET /api/credentials` show only the
provider and the key type, never the key.

### Custom providers

An endpoint of your own is a custom provider. It speaks one of three protocols, and pi-ai sends the
requests, so lune-memory has no client of its own:

| `api`                | Protocol                | Base URL               | Model list                 |
| -------------------- | ----------------------- | ---------------------- | -------------------------- |
| `openai-completions` | OpenAI Chat Completions | Ends in `/v1`          | `GET <base URL>/models`    |
| `openai-responses`   | OpenAI Responses        | Ends in `/v1`          | `GET <base URL>/models`    |
| `anthropic-messages` | Anthropic Messages      | The host without `/v1` | `GET <base URL>/v1/models` |

Add one on the settings page (**Models & keys**, **Add provider**), with `lune-memory provider add`,
or with `POST /api/providers`. The provider id has letters, digits, dots, dashes and underscores,
and starts with a letter or digit. It must differ from every provider of pi-ai. The base URL is
HTTP or HTTPS with no user name, password, query string or fragment, and a trailing slash is
removed. The key goes to `credentials.json`, never to `models.json`, and it must be one line.
Adding a provider lists its models unless you turn that off. A failed listing keeps the provider:
fix the cause and run `provider scan`. A scan that cannot finish all pages leaves the existing
model list in place.

`models.json` uses the Pi format for these three protocols, including provider headers,
compatibility settings and model overrides. It accepts `//` comments and trailing commas. A write by lune-memory keeps
every field that it does not manage, but drops the comments. A symlink stays a symlink, so
`models.json` can point to the file of Pi. A file that does not parse or validate loads no
provider of its own and applies none of its settings to the providers of pi-ai. The settings page
and `provider list` show why, and Dreaming does not run until the file is fixed, so no session
goes to a default endpoint instead of the gateway that the file names. A single provider entry that
is invalid is left out and reported, and the others still load.

```json
{
    "providers": {
        "magpie": {
            "name": "Magpie",
            "baseUrl": "http://127.0.0.1:3425/v1",
            "api": "openai-completions",
            "models": [{ "id": "auto/auto", "name": "Auto", "contextWindow": 200000 }]
        }
    }
}
```

A scan replaces the `models` of the provider with the list of the endpoint. It reads the names, the
context window, the output limit, the image input, the price and the reasoning levels as the
endpoint states them. For gateways that list `reasoning_levels` or `supported_reasoning_levels`,
`none` or `off` maps to `thinkingLevelMap.off`, while omitting both marks `off: null` so always-on
reasoning models clamp `off` upward instead of sending an unsupported disable level; Anthropic
reasoning models that advertise adaptive thinking (or `capabilities.effort` unless adaptive
thinking is explicitly unsupported) also set `compat.forceAdaptiveThinking`. A model that lists `/v1/responses` as its only native endpoint gets the
OpenAI Responses protocol. Switching between OpenAI and Anthropic also sets the model's base URL
to match the SDK's `/v1` handling and keeps any gateway path prefix. A model that does not output
text, such as an embedding model, is left out. Additional settings that a scan does not set, such as
custom `compat` flags, belong to `modelOverrides`, which a scan keeps. The scan sends the key of the provider as `Authorization: Bearer`, or as `x-api-key`
with Anthropic Messages. Neither a scan nor a model call follows a redirect, because the request
holds the key and, for a model call, the session text. A scan reports the new address without
credentials or its query string; a model call reports the redirect status. Set the base URL to
the final address before trying again.

As in Pi, `apiKey` and `headers` take a literal, a `$ENV_VAR` template or a `!command`. Resolved
keys and headers are checked before a request; errors omit their values and shell commands.
A provider with `oauth` is not supported. `provider list` marks a missing provider-level protocol
or URL as defined per model.

## Command line

```text
lune-memory <command> [options]
```

| Command                                                                                                                                      | Purpose                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `setup`                                                                                                                                      | Show the state of each harness                                                                               |
| `setup <harness> [--root dir] [--disable]`                                                                                                   | Turn import of one harness on or off and print the next steps                                                |
| `setup <claude\|codex\|antigravity> --install-hook`                                                                                          | Add the SessionStart hook; not for `pi`                                                                      |
| `setup <claude\|codex\|antigravity> --remove-hook`                                                                                           | Remove the SessionStart hook; not for `pi`                                                                   |
| `settings [--print]`                                                                                                                         | Open the local web console; `--print` only prints the address                                                |
| `web [--view v] [--project id] [--print]`                                                                                                    | Open the local web console, optionally deep-linking to a view (`overview`, `memory`, `graph`, `state`, etc.) |
| `l1 [--harness h] [--session id] [--cwd dir]`                                                                                                | Print the session summary for a folder                                                                       |
| `search <query...> [--project id \| --all] [--harness h] [--session id] [--since time] [--until time] [--limit n] [--context n] [--cwd dir]` | Search transcripts                                                                                           |
| `location [--cwd dir]`                                                                                                                       | Print the project of a folder and its view paths                                                             |
| `import [harness...]`                                                                                                                        | Import new sessions now                                                                                      |
| `dream [--force] [--project id\|_unassigned] [harness:id...]`                                                                                | Run a Dreaming pass now                                                                                      |
| `status`                                                                                                                                     | Show the daemon, the import, the Dreaming and the view state                                                 |
| `runs [--limit n]`                                                                                                                           | List the latest passes                                                                                       |
| `sessions [--limit n] [--project id\|_unassigned]`                                                                                           | List imported sessions                                                                                       |
| `revert <run> [--reprocess]`                                                                                                                 | Undo a pass; `--reprocess` marks its sessions unprocessed                                                    |
| `forget <harness> <id>`, `forget <harness:id>`                                                                                               | Delete a session and the memory that only it supports                                                        |
| `regenerate`                                                                                                                                 | Write a new Markdown generation                                                                              |
| `projects [--merged]`                                                                                                                        | List projects; `--merged` includes merged ones                                                               |
| `register <path> [--name name]`                                                                                                              | Make a folder outside Git a project                                                                          |
| `rename <project> <name...>`                                                                                                                 | Rename a project                                                                                             |
| `merge <source> <target>`                                                                                                                    | Move one project into another                                                                                |
| `split <git_common_dir\|remote\|path> <value> [--name name]`                                                                                 | Move one locator and its sessions to a project of its own                                                    |
| `config get [key.path]`                                                                                                                      | Print the configuration or one value                                                                         |
| `config set <key.path> <value>`                                                                                                              | Change one value; the value is JSON or text                                                                  |
| `credential list`                                                                                                                            | List the stored keys without their values                                                                    |
| `credential set <provider>`                                                                                                                  | Store a key that you give on stdin                                                                           |
| `credential remove <provider>`                                                                                                               | Remove a stored key                                                                                          |
| `provider list`                                                                                                                              | List the custom providers, their protocol and URL, and their model count                                     |
| `provider add <id> --api <protocol> --url <base URL> [--name name] [--key] [--no-scan]`                                                      | Add a custom provider; `--key` reads the key from stdin                                                      |
| `provider scan <id>`                                                                                                                         | List the models of a custom provider again                                                                   |
| `provider remove <id>`                                                                                                                       | Remove a custom provider and its stored key                                                                  |
| `daemon [run\|start\|stop\|status]`                                                                                                          | Run the daemon in front, start it in the background, stop it or show it                                      |
| `mcp [--harness h] [--session id] [--cwd dir]`                                                                                               | Run the MCP server over stdio                                                                                |
| `hook --harness <claude\|codex\|antigravity>`                                                                                                | SessionStart hook; reads the hook input on stdin                                                             |

`--home <dir>` selects the memory folder. It can come before the command name, as in the hook and
MCP commands that `setup` writes. `--json` prints JSON. `--help` and `--version` work with every
command. The CLI calls the daemon when it runs and opens the database itself when it does not.

`dream` with no `--project` covers every project, and with no `harness:id` every eligible
session. `--project _unassigned` covers the sessions outside any project. A pass with `harness:id`
sessions does not check the [instruction files](#instruction-files). The next pass without them
does.

| Exit code | Meaning                 |
| --------- | ----------------------- |
| 0         | Success                 |
| 1         | Runtime error           |
| 2         | Wrong command or option |

## MCP tools

`lune-memory mcp` serves these tools over stdio. The server fills in `session_id` and `cwd` from
its options when the agent leaves them out. In Pi the extension fills them in from the session.

### `transcript_search`

Search earlier sessions. The result lists matching events with an excerpt and the events around
each match.

| Argument       | Type    | Default                 | Meaning                                                                           |
| -------------- | ------- | ----------------------- | --------------------------------------------------------------------------------- |
| `query`        | string  | required                | Words to find; all words must match, and double quotes mark an exact phrase       |
| `project`      | string  | project of `cwd`        | Project id to search; when `cwd` is in no project, the search covers all sessions |
| `all_projects` | boolean | `false`                 | Search every project and the sessions outside projects                            |
| `harness`      | string  |                         | `pi`, `claude`, `codex` or `antigravity`                                          |
| `session`      | string  |                         | One session id                                                                    |
| `since`        | string  |                         | ISO time; events at or after it                                                   |
| `until`        | string  |                         | ISO time; events before it                                                        |
| `limit`        | integer | `10`                    | Results, 1 to 50                                                                  |
| `context`      | integer | `1`                     | Events before and after a match, 0 to 5                                           |
| `cwd`          | string  | the folder of the agent | Folder that selects the project                                                   |

An event line shows its flags in brackets: `untrusted`, `memory-derived`, `instruction file`,
`user answer` and `abandoned branch`. [Import](#import) explains them.

### `note_write`

Save a note. A `cwd` in a project gives a note of that project. Any other note is a global
candidate that only the global pass can promote to Global Memory.

The note is provisional until a Dreaming pass reviews it. The note becomes active only when the
review keeps or corrects it and live session evidence supports it. With no review or no live
evidence, it stays provisional and the next revision of the session reviews it again. A
retraction in the review retires it. An open item on a closed branch is retired too. When the
view write fails, the note is saved and the result says that the views do not show it yet, so the
agent does not write it again.

| Argument     | Type   | Meaning                                                                                  |
| ------------ | ------ | ---------------------------------------------------------------------------------------- |
| `title`      | string | Required, up to 200 characters                                                           |
| `body`       | string | Required, up to 20000 characters                                                         |
| `kind`       | string | `note` (default), `decision`, `lesson`, `fact`, `open_item`, `reference` or `preference` |
| `sources`    | array  | Up to 50 objects, each with optional `harness`, `session_id`, `event_key` and `item_id`  |
| `session_id` | string | The session that writes the note                                                         |
| `cwd`        | string | Folder that selects the project                                                          |

### `note_update` and `note_retract`

`note_update` takes `id`, `title` and `body`, and an optional `session_id`. It changes only a
provisional note of the same session. A note that Dreaming reviewed does not change; write a new
note instead. `note_retract` takes `id` and an optional `session_id`, and retires a note of the same
session.

### `memory_location`

Takes `cwd` and returns the project and the folders of its index, wiki, notes, transcripts and
Global Memory.

## Harness integration

| Harness     | Session summary                      | Tools                                          |
| ----------- | ------------------------------------ | ---------------------------------------------- |
| Claude Code | SessionStart hook in `settings.json` | `claude mcp add --scope user lune-memory -- …` |
| Codex       | SessionStart hook in `hooks.json`    | `codex mcp add lune-memory -- …`               |
| Antigravity | SessionStart hook in `hooks.json`    | `agy mcp add lune-memory -- …`                 |
| Pi          | Pi extension, system prompt section  | Pi extension                                   |

The Claude Code hook goes into `$CLAUDE_CONFIG_DIR/settings.json` or `~/.claude/settings.json`, with
the matcher `^(startup|resume|clear|compact|fork)$`. The Codex hook goes into
`$CODEX_HOME/hooks.json` or `~/.codex/hooks.json`, with the matcher `startup|resume|clear|compact`,
and `setup` sets `hooks = true` under `[features]` in `config.toml`. The Antigravity hook goes into
`~/.gemini/config/hooks.json`, in the group `lune-memory` with a `SessionStart` handler and no
matcher. That file names a group first and then the events of the group, so `setup` adds and
removes only its own handler and leaves every other group as it is. A group with
`"enabled": false` does not count as installed, and `--install-hook` removes that flag from the
`lune-memory` group. The hook reads `conversationId` and the folder from the payload that
Antigravity sends and prints the summary as an `injectSteps` system message. All three hooks have a
30-second timeout. `setup` backs up a file before it changes it and keeps the hooks of other tools.

`setup` also prints how a sandboxed session reads the memory files under `~/.lune-memory/views`.
Claude Code asks before its Read tool opens a file outside the project. The printed rule
`Read(//<absolute path>/**)` goes into `permissions.allow` in `settings.json`, and `setup` does not
add it. The default Codex sandbox can read files outside the project; when your sandbox limits
reads, allow the views folder. Antigravity reads files outside the workspace without asking in
Auto mode; when your permission rules ask or deny such reads, allow the views folder. These
settings are not tested in a real sandbox, so check them in your harness.

The Pi extension registers the five tools as Memory Search, Memory Note, Memory Note Update,
Memory Note Retract and Memory Location. It reads the session summary at session start and again
after a compaction. It sets the summary as the same system prompt section on every turn, so the
prompt cache holds. Before an agent turn it waits up to 10 seconds for a pending read. A read that
ends after a newer read, or after the session ends, is dropped, so an old summary never replaces a
newer one. At session start it shows a hint when Pi import is off.

## Import

Each import reads the session files of the enabled harnesses and stores the new or changed events.
A file that did not change is not imported again.

- The import follows a symlink in a harness root only when its real path is in the real root.
- A message with a content shape that the adapter does not know makes the import of that file
  fail. A Claude Code file with a cycle in the parent chain of its active path fails too. The
  file and its session get the error, `import` prints it and exits with 1, and the earlier events
  stay. The import does not skip the unknown events, because that would remove them. A text
  block whose `text` is not a string is an unknown shape too.
- Claude Code events take the order of the parent chain. A file that is in chain order keeps its
  order. The active path ends at the last message in chain order, not at the last line of the
  file.
- A Codex event key is the full SHA-256 of its line, so a record keeps its key when other lines
  change. A record that is written again becomes a removed event and a new event.
- An Antigravity session is the file `transcript_full.jsonl` in
  `<root>/<id>/.system_generated/logs`, and the folder name is the session id. The shorter
  `transcript.jsonl` next to it is not read. The transcript names no working folder, so the
  adapter reads the folder and the title from `conversation_summaries.db` in the parent folder of
  the root, which it opens read-only, and takes the folder from `conversations/<id>.db` when the
  summaries have none. A conversation that has a parent conversation is a subagent run, not a
  session, and it is not imported. When no folder is known, the session has none and the import
  warns. The import compares only the transcript file, so a title change in the database alone does
  not import the session again.
- An Antigravity tool result is a step of its own with no call id, so the adapter pairs each result
  with the earlier calls in order. An event key is `s<step>`, with `:c<n>` for the nth tool call of
  a step. When the person rewinds a conversation, the steps from the rewound step on become removed
  events, and the steps that replace them get the line number in their key. The adapter drops the
  thinking text, the `Reminder:` system messages and the metadata blocks that Antigravity adds
  after a request, and counts them in the filtered totals. It keeps the other system messages as
  notices. The answer of its `ask_question` tool is a user answer.
- A tool call that reads a memory file comes from the memory itself. A relative path counts when
  it resolves to a memory file from the working folder of the call, or from a folder after `cd`,
  `workdir` or a similar word. An absolute path outside the memory folder does not count, also in
  a session that runs in the memory folder.
- A tool call that reads or edits an instruction file of its session, and its result, come from
  an instruction file. The instruction files of a session are the files that its harness loads
  for the session folder, global files included. [Instruction files](#instruction-files) lists
  them for each harness. A Pi session marks only the files of Pi, a Codex session only the files
  of Codex, an Antigravity session only the files of Antigravity, and a Claude Code session only
  the files of Claude Code. For example, a Codex session
  that reads `~/.claude/CLAUDE.md`, or the `CLAUDE.md` of the project, gives normal events.
- A call counts when every path of a read, edit or write tool, or every file of an `apply_patch`,
  is an instruction file of the session. A shell command counts when it only prints such files
  with `cat`, `head`, `tail`, `nl` or `sed -n`, also when the user runs it with `!` in Claude
  Code or Pi. A call that also does other work is a normal event. A Pi code tool that runs a
  script is a normal event too, also when each call of the script reads an instruction file,
  because the script can print other output. Import compares real paths, so
  a symlink names the file that it points to. A path that names no file at import time does not
  count, and a relative path counts only when the working folder of the call is known. Dreaming
  does not take these events as evidence.
- An answer of the user to a question of the agent is a user answer: the result of the Claude
  Code `AskUserQuestion` tool, and the answer of a Pi ask tool. A cancelled question gives no
  answer. Dreaming takes a user answer as a user statement. Codex keeps such an answer as a user
  message.
- When events are removed or moved, the next remaining event, or the new last event, becomes
  unprocessed again, so the next pass sees the change. A session that loses all its events stays
  in the queue until a pass reviews the items that cite it.
- A changed session with no branch in its transcript takes the branch that its work tree has
  checked out now. A work tree on a detached HEAD gives no branch.

## Session summary (L1)

L1 starts with links to the project index and Global Memory. When an active Project Index
exists, the project map shows its opening sentence and up to eight active wiki pages in the
order they are linked in the index. The preview trims this map first when space is tight.
L1 lists up to 10 active items,
with global preferences first, then current-project preferences, then working states. Within
each category, entries are sorted by `updated_at` from newest to oldest. L1 includes working
states of branches checked out in live worktrees and project-wide working states when the
session has no current branch. Working-state headings identify the branch when available.
Each entry shows its title and a one-sentence excerpt. Entries with `tool` or `inference` trust
show that label, and a project exception names its global preference. To read an individual
entry, look up its title in the linked project or global index. A title that the index spells
differently, or that matches another eligible entry in the same scope, also shows the short file
ID. Search for that ID in the index to find the entry.

If Git reports only an external metadata directory for the primary worktree, L1 uses the
configured or previously seen checkout path to verify the worktree. Opening a session in
that checkout lets Lune Memory see its path.

The injected text fits within 200 lines and 25 KiB, including the wrapper and any link
to the complete list. If the preview omits any eligible entry, L1 links to the complete
read-only Markdown list under `views/`, where each title links to its page. The API sets
`overBudget` when all eligible entries in the startup format would exceed the line or byte
limit. Its `lines` and `bytes` fields measure the injected text.
Each L1 request uses the current active items. SQLite stores the memory and its evidence in full.

The Project Index maps topics to wiki pages and lists links to its notes. The Global Memory
index at `views/global/index.md` includes the global notes and a directory of other projects
and their indexes. `memory_location` also resolves those paths for a supplied `cwd`. Use
`transcript_search` when you need details from a past session.

## Projects

A folder in a Git repository belongs to the project of that repository. Three locators identify a
project:

- `git_common_dir`: the shared `.git` folder, so all worktrees of a clone match
- `remote`: the normalized fetch URL of each remote of the repository, so all clones match
- `path`: a folder outside Git that you registered

A remote URL becomes `host/path`, with no protocol, no user and no `.git`, and a lowercase host.
The default port of the protocol goes away. Another port stays (`host:2222/path`), because two
services on one host are two remotes. scp syntax, `git+ssh` and `ssh+git` count as ssh. A remote
that is a local path or a `file:` URL is not a locator, so unrelated clones of a local repository
stay apart. Sessions in a folder outside any project stay unassigned until you register the
folder. Registration moves the already imported sessions of that folder to the project and marks
them unprocessed.

A clone that moves keeps its project when it has a remote, and the project root follows it when
the old root no longer exists. A moved clone with no remote becomes a new project; `merge` joins
it to the old one. The branch of a folder is read from its work tree on each request, so a branch
switch shows at once.

Dreaming reads the state of each branch from Git. In one clone, a branch is deleted when no local
or remote-tracking ref has its name, merged when no worktree has it checked out and its tip is in
a mainline branch, and open in all other cases. Across the clones of a project, open wins over
merged and merged wins over deleted. A clone folder that is no longer a repository does not
count. Existing `main`, `master`, `dev`, `develop` and `trunk` branches stay open. Git worktree
records for missing directories or records marked prunable do not keep branches open.

`merge` moves the sessions, items and locators of one project into another and hides the source.
`split` moves one locator and its sessions to a project of its own and marks those sessions
unprocessed, so the next pass builds the memory of that project. It also moves each item whose
evidence all comes from the moved sessions, and each item without evidence that a moved session
wrote, and prints both counts. A provisional note goes with the session that wrote it. When the
locator was the root of the old project, the root moves to a clone or a path that stays. A
project with no root gets one on the next request from its repository. A split never moves a
locator into a project that is in use.
When the locator made a project that was merged away (the first project of its Git common dir or
registered path, or the project of an earlier split of the locator), `split` brings that project
back with its old name, unless you give `--name`. Otherwise the split makes a new project. When
the locator made the project that it is in, that project keeps its id and items.

## Dreaming

A session takes part in a pass when it has unprocessed events and no change for `idleHours`.
`dream --force` ignores the idle time and the attempt limit. A pass:

1. Fixes a snapshot of each eligible session, up to `maxSessionsPerPass` sessions and
   `maxCharsPerSession` characters per window. Unused pass slots expand long incomplete sessions
   round-robin up to `maxWindowsPerSession` consecutive windows so one Organizer batch reconciles
   them together. Other sessions wait for the next pass.
2. Runs the Analyzer for each session window, `concurrency` at a time. It sees the new events, a
   short lead-in, any notes and earlier items to review, the shared instruction files of the
   project, and up to 80 other project titles to help it recognize duplicates. A user can state a
   preference or adopt a suggestion. The Analyzer is asked to cite both the suggestion and its
   acceptance and preserve their scope.
3. Runs the Organizer for projects with findings or review work. An explicit empty result can
   advance the session cursor without calling the Organizer. A malformed reply leaves the
   affected input available to retry. The Organizer sees up to 300 items, the Analyzer results
   (with up to 1,000 characters per cited event) and shared instruction files, and returns changes
   to notes, branch state, and cross-kind retirements of superseded items. The backend checks each
   change and its evidence. Large multi-session projects run in sequential Organizer batches,
   with a soft limit of 30 candidates or 90,000 estimated characters per batch. Each session's
   windows stay together, and each batch sees the items committed by earlier batches. When an
   instruction file changed, an [instruction check](#instruction-files) runs in the final batch.
4. Runs the global pass. It keeps up to 400 preferences that apply in every project.
5. Runs project synthesis when due. The planner selects cross-session topic clusters (at least 5
   items across 2 sessions) or dense single-session workflow/topic clusters (at least 8 items from
   1 session), plus duplicate groups and optional superseded groups for the Consolidator to merge
   or retire before writing wiki pages and the Project Index. The project can retain standalone
   notes without creating a wiki page.
6. Writes a new Markdown generation after a project, global, or synthesis pass commits.

Each project batch and the global pass commit in separate transactions and record separate
runs. If a batch fails, earlier batches stay committed and the remaining sessions wait to retry.
A pass with a successful commit and a failure ends `partial`. Each change records its run, so
`revert <run>` restores the items of the run. A restored item stays in its current project, even
when the run predates a `split`. A failed session gets another attempt in the next pass, up to
`maxAttempts` for each revision. Use `dream --force <harness>:<session-id>` to retry a stopped
revision. The session list and event detail expose `initialArchiveOnly` for the first import:
`true` when the history window sent it straight to L4, `false` when ordinary processing applied,
and `null` for records predating this field. Later imports preserve that history.

The import goes on during a pass. A pass commits an event as processed only when its hash is the
hash that the model saw, so an event that changed during the pass stays unprocessed for the next
pass. An import that removes or moves events during a pass also stops the pass from marking the
next event processed.

Pi, Claude Code, Codex, and Antigravity each apply a deterministic projection to new Analyzer
events. Large tool output keeps its beginning, diagnostic lines, and end. Large file reads and
edit payloads keep bounded excerpts, and a compaction summary is shortened when earlier session
events are available. The projection strips terminal noise, shortens routine tool confirmations,
and folds repeated untrusted output within the same window. L4 transcripts retain the full text.
User messages, assistant messages, structured user answers, and compaction summaries without earlier
evidence retain their full text across as many windows as needed.

### Evidence

Every change needs live evidence, the project index and the wiki pages included. Live evidence
is an event that exists, did not come from the memory itself, and has the hash that the model
saw. Existing item sources are fixed before the Analyzer runs, including a missing source;
restoring one during the pass does not make it reviewed evidence. A change that cites evidence
that changed or disappeared is rejected as a whole, and its events stay unprocessed. Events
that the memory put into a session, such as the session summary, and events that read or edit an
instruction file of their session are context, not evidence. The Analyzer does not take them as
new facts, and they do not make a session eligible.

A project preference needs a trusted user statement in its evidence: a user message or a user
answer. The backend rejects a create, an update or a merge of a project preference when its
evidence, old sources included, has none. A preference note of the project stays provisional
without one.

An event off the active conversation path, such as an abandoned attempt, supports only a lesson, a
fact or a reference. An active item in any scope goes to review in the next pass of a session when
it cites an event of that session that is gone, came from the memory, or reads or edits an
instruction file. An item of another kind also goes to review when it cites an event that left the
active path. The pass retires the item when the Analyzer lists it as unsupported, no other session
supports it, and all its other evidence in the session was in the snapshot. Otherwise the item
drops the dead sources of the session. When no live evidence stays, it keeps its sources and
becomes `source-missing`. A pass reviews at most 40 items of a session; when more need review, the
session stays in the queue for the next pass.

### Branches

When a branch is merged or deleted, the next pass retires its Working State and its open items,
provisional notes included. A Working State change for a closed branch is rejected, and an open
item for a closed branch loses its branch.

### Instruction files

The shared instruction files of a project, such as `AGENTS.md` and `CLAUDE.md`, belong to the
user. Every session of the project loads them, so the memory keeps only what they do not say.

The adapter of each harness lists the files that the harness loads when a session starts in a
folder. [Import](#import) marks the reads and edits of these files in the sessions of that
harness, and Dreaming finds the shared files with these lists.

- **Pi** loads the global file of its agent folder, `PI_CODING_AGENT_DIR` or else
  `~/.pi/agent`. Then it loads one file in each folder from the session folder up to the root of
  the file system, the root included. In each folder, and in the agent folder, Pi takes the first
  readable file of `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md` and `CLAUDE.MD`.
  In a Git worktree inside its main checkout, Pi does not load the file of the main checkout that
  has the name of the file of the worktree.
- **Codex** loads the global file of `CODEX_HOME`, or else `~/.codex`: the first of
  `AGENTS.override.md` and `AGENTS.md` that has text other than white space. Then it loads one
  file in each folder from the Git root down to the session folder, or in the session folder
  alone outside Git: `AGENTS.override.md` when it exists, and `AGENTS.md` otherwise.
- **Claude Code** loads the managed file of the system:
  `/Library/Application Support/ClaudeCode/CLAUDE.md` on macOS,
  `C:\Program Files\ClaudeCode\CLAUDE.md` on Windows and `/etc/claude-code/CLAUDE.md` on other
  systems. It loads `CLAUDE.md` and the `rules` folder of its config folder, `CLAUDE_CONFIG_DIR`
  or else `~/.claude`. In each folder from the session folder up to the root of the file system,
  but not the root, it loads `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` and the
  `.claude/rules` folder. A rules folder gives its Markdown files and the Markdown files of its
  subfolders. Claude Code also loads the files that the `@path` imports of a loaded file name, up
  to 5 hops. An import in a code block or a code span does not count, and an import path that
  starts with `~/` starts at the home folder. A file that cannot be read does not count.
- Claude Code loads the `CLAUDE.md` and `CLAUDE.local.md` files and the rules of a subfolder of the
  session folder later, when it reads a file in that subfolder. Import marks them for Claude Code
  sessions, but Dreaming does not take them as shared.
- **Antigravity** loads `GEMINI.md` and `AGENTS.md` from `~/.gemini` and from `~/.gemini/config`,
  and the Markdown files of `~/.gemini/config/rules`. Then it loads `GEMINI.md`, `AGENTS.md` and
  the Markdown files of `.agents/rules` in each folder from the Git root down to the session folder,
  or in the session folder alone outside Git. The global folders come from the home folder, not from
  a variable.

The global folders come from the environment of the `lune-memory` process that imports the
sessions, the daemon or the command line, and not from the environment of each session. A
relative `PI_CODING_AGENT_DIR`, `CODEX_HOME` or `CLAUDE_CONFIG_DIR` starts at the session folder.
Lune Memory does not read the Codex settings `project_doc_fallback_filenames` and
`project_doc_max_bytes`, so it does not mark a fallback file of Codex.

A file is shared when every harness with sessions in the project loads it in every folder where a
session of the project starts. These folders are the project root while it exists, each session
folder that still exists, and the top folder of the checkout of each of these folders. So the
folder of a removed worktree does not count. Sessions of merged projects count too. A file that
only some of these harnesses load is not shared. For example, a project with Pi and Claude Code
sessions shares `AGENTS.md` only when `CLAUDE.md` imports it. Files of parent folders and global
files count too: a project with only Claude Code sessions shares `~/.claude/CLAUDE.md`, but a
project with Claude Code and Codex sessions does not.

Each worktree and each clone of the project is a checkout of its own. The top folder of a
checkout is the nearest folder with a `.git` entry, or the project root of a project outside Git.
A file in a checkout is the same file in each checkout when its path from the top folder and its
text are the same. So a file that only one checkout has, such as an `AGENTS.md` that is not
committed, is not shared, and a file that a branch changed is not shared either. In a worktree
inside the main checkout, a file of the main checkout is a file of a parent folder. It is not
shared, also when the sessions in the main checkout load it. Files outside a checkout are
compared by real path, so a symlink can make one file the global file of two harnesses.

The model sees a label for each file. A file in a checkout has its path from the top folder of the
checkout, such as `AGENTS.md` or `.claude/rules/testing.md`. When this path starts with a folder
named `~`, the label starts with `./`. A file in the home folder has `~/` and its path in the home
folder, such as `~/.claude/CLAUDE.md`. Another file has its absolute path. The files in a
checkout come first, in the order of their paths, and the other files follow in the order of
their real paths. So a file outside the checkout never takes the place of a checkout file in the
character limit.

The Analyzer and the Organizer see up to 32,000 characters of the shared files, in whole lines.
They do not record what the files say. So a preference that a shared global file states does not
reach Global Memory from that project. When the user asks for a rule to be written into an
instruction file, the file is its home, so they record no item for it. An item can keep a part
that adds to or changes a rule of the files. When the files cannot be read, the sessions and the
run of the project fail, so that the memory does not record what the files say.

The database stores the text and the hash of each shared file as of its last check. A pass
without a session list compares the shared files of each project with this text. When a file
changed, an instruction check runs in the final project batch, after the Organizer:

1. It marks the lines that are new or changed since the last check. A line that moved counts as
   unchanged. On the first check of a file, every line counts as new.
2. It shows the files and the project items to the model, one call for about 12,000 characters
   of items. It checks active, `source-missing` and provisional items, but not wiki pages or the
   Project Index. A note review can make a provisional note active in this pass or later, and a
   later check sees only the lines that change after it. A call shows up to 4,000 characters of
   an item body, and an item with a longer body is never retired.
3. The model lists the items that a line covers or contradicts. The backend retires an item only
   when that line is marked:
    - **Covers.** The files state all of the item, and the marked line states its main rule or
      fact.
    - **Contradicts.** The item and the line ask for different things in the same case. The
      backend retires the item only when it did not change after the last check, so that the
      line is the newer rule. On the first check of a file, the age of a line is unknown, and a
      contradiction is only a warning.
4. The retirements and the stored files commit in the transaction of the project run. First, the
   commit reads the shared files again. When a file or the list of shared files changed after the
   check read them, the commit applies no check and does not store the files, and the next pass
   checks them again. The run then has the warning
   `Instruction files changed after the instruction check read them: no check was applied, and the next pass checks the files again`.
   When the files cannot be read at this time, the project run fails.

An item that the Organizer changed in the same transaction, or that changed after the call saw it,
stays. Every finding that does not retire an item is a warning of the project run, for example
`Item i-… contradicts AGENTS.md:6 (not retired: first check of the file)`. A retirement is a
warning too, such as `Retired i-…: covered by AGENTS.md:7`. `lune-memory runs --json` shows the
warnings, and `revert <run>` restores the retired items. The stored files stay, so a later check
looks only at the lines that change after it.

When a call fails, the project run fails, the files are not stored, and the next pass checks them
again. When the project has no item to check, or no line that the model sees changed, such as
when lines were only removed, the pass stores the files without a model call. A changed line
after the 32,000-character limit gives a warning, because no model sees it. Without a configured
model, the check waits for a later pass. A change to a global file starts a check in each project
that shares the file. The global pass and the sessions outside a project do not see the
instruction files.

An upgrade adds the marks of [Import](#import) only to the events of a session file that changes
after it. The first check after the upgrade sees every line as new.

### Global pass

The Analyzer, Organizer and global model decide whether a user preference applies across
projects, whether later statements withdraw it, and which existing preference they concern.
They read the cited evidence and its context; the backend does not classify language with
keywords, negation patterns or word overlap. A promotion needs a model judgment of generality
backed by trusted user evidence, or trusted user evidence in two or more projects. The backend
checks the sources, references, scopes and evidence revisions before committing the result.

Creating or widening a project preference with cross-project scope requires agreement between
the Analyzer and Organizer. The Organizer must cite a general preference candidate or one of
its events. A scope change also requires a live user statement in the update evidence. The
project run warns when none of a general preference candidate's events appear in an Organizer
operation or a global note review that keeps or corrects the note.

A preference marked as cross-project can be promoted in the same Dreaming pass. A global update
keeps the project preferences it cites in `from` active, including any project exceptions.

When global preferences exist, new trusted user statements from eligible sessions outside a
project go to the global model. It can keep the preferences unchanged, update them or retire
them according to the user's meaning. A project session contributes through project preference
items; routing its global Note for review does not make its messages outside-project evidence.
Stale item-based operations remain pending for a later global pass.

A global note becomes active only when the global pass keeps or corrects it with live evidence
cited by that review. Its supplied source list alone does not complete a review. Global Notes
still reach review when their writer's folder is registered as a project. Without such a review
a Note stays provisional, and a retract review retires it.

A global pass that fails `maxAttempts` times in a row waits for new input: a project preference
that changed after the last failure, or new results. `dream --force` ignores this limit.

A reverted global run counts as the last global run, so the next pass does not repeat the
reverted result without new input. `revert <run> --reprocess` marks the sessions of the run
unprocessed, so the next pass analyzes them again.

## Local API

The daemon listens on `127.0.0.1` on a free port. `daemon.json` holds the address and a random
token of 32 bytes in base64url. Only the allowlisted web console assets (`/`, `/ui/app.css`,
`/ui/app.js`, its modular `/ui/{core,components,graph,views}/*.js` scripts and
`/ui/vendor/d3-force.js`) are public. Every other request, also to a path that does not exist, needs
`Authorization: Bearer <token>`. The check uses the path after the router decodes it.

| Check                                                    | Response |
| -------------------------------------------------------- | -------- |
| Host is not `127.0.0.1`, `localhost` or `[::1]`          | 403      |
| `Origin` is not a loopback origin                        | 403      |
| Token is missing or wrong                                | 401      |
| Route does not exist                                     | 404      |
| Unknown or missing project, run, session, note or folder | 404      |
| Invalid input or a rejected operation                    | 400      |
| Other error, such as a failed SQLite or file operation   | 500      |

Errors have the body `{ "error": "<message>" }`. The settings page gets the token from the
address fragment, so the token does not go to the server log or the `Referer` header.

| Method and path                         | Purpose                                                                                                                                                                 |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`                       | `{ ok, version, pid, busy }`; `busy` is true while a pass runs                                                                                                          |
| `POST /api/l1`                          | Session summary for `harness`, `sessionId`, `cwd`                                                                                                                       |
| `POST /api/notes`                       | Write a note                                                                                                                                                            |
| `PUT /api/notes/:id`                    | Update a note                                                                                                                                                           |
| `POST /api/notes/:id/retract`           | Retract a note                                                                                                                                                          |
| `POST /api/search`                      | Search transcripts                                                                                                                                                      |
| `POST /api/location`                    | Project and view paths of a folder                                                                                                                                      |
| `POST /api/import`                      | Import now                                                                                                                                                              |
| `POST /api/dream`                       | Run a pass; `wait: false` returns 202 at once                                                                                                                           |
| `POST /api/regenerate`                  | Write a new Markdown generation                                                                                                                                         |
| `POST /api/runs/:id/revert`             | Revert a pass                                                                                                                                                           |
| `POST /api/sessions/forget`             | Forget a session                                                                                                                                                        |
| `GET /api/status`                       | Daemon, import, Dreaming, view state and item counts (`counts.items` and `counts.itemsByKind`)                                                                          |
| `GET /api/memory/state`                 | Read-only memory diagnostics (`?project=`, `?live=1\|0`): item matrix, Dreaming queue, branches, instructions, global pass and projections                              |
| `GET /api/memory/l1`                    | Read-only L1 startup preview (`?project=`, `?branch=`, `?live=1\|0`) with budget counters and structured entry list                                                     |
| `GET /api/memory/items`                 | Paginated read-only memory items (`?scope=`, `?project=`, `?kind=`, `?status=`, `?trust=`, `?origin=`, `?branch=`, `?general=`, `?q=`, `?sort=`, `?limit=`, `?offset=`) |
| `GET /api/memory/items/:id`             | Read-only item detail with Markdown body, outgoing links, backlinks with snippets, L4 evidence and revision history                                                     |
| `GET /api/memory/graph`                 | Read-only memory relationship graph (`?scope=`, `?project=`, `?includeRetired=`, `?includeGhosts=`, `?includeSessions=`, `?includeCoSession=`, `?focus=`, `?hops=`)     |
| `GET /api/logs`                         | Recent daemon log lines, file path and truncation flag                                                                                                                  |
| `GET /api/runs`                         | Latest passes                                                                                                                                                           |
| `GET /api/runs/:id/changes`             | Read-only item revision diffs committed by a specific run                                                                                                               |
| `GET /api/projects`                     | Projects and their locators                                                                                                                                             |
| `GET /api/sessions`                     | Imported sessions                                                                                                                                                       |
| `GET /api/sessions/:harness/:id/events` | Paginated L4 session event stream (`?aroundSeq=`, `?offset=`, `?limit=`, `?includeBackground=`) with reverse `citedBy` memory citations                                 |
| `GET /api/config`, `PUT /api/config`    | Read or replace the whole configuration                                                                                                                                 |
| `GET /api/credentials`                  | Stored providers and key types                                                                                                                                          |
| `PUT /api/credentials/:provider`        | Store a key; an empty key removes it                                                                                                                                    |
| `GET /api/providers`                    | `{ providers, error }`: providers and models of pi-ai and `models.json`; `error` says why `models.json` did not load                                                    |
| `POST /api/providers`                   | Add a custom provider; 201 with `{ id, scan, scanError }`                                                                                                               |
| `DELETE /api/providers/:id`             | Remove a custom provider and its stored key                                                                                                                             |
| `POST /api/providers/:id/scan`          | List the models of a custom provider again                                                                                                                              |
| `POST /api/projects`                    | Register a folder                                                                                                                                                       |
| `POST /api/projects/merge`              | Merge two projects                                                                                                                                                      |
| `POST /api/projects/split`              | Split a locator off                                                                                                                                                     |
| `POST /api/projects/:id/rename`         | Rename a project                                                                                                                                                        |
| `GET /api/events`                       | Server-sent events                                                                                                                                                      |

`GET /api/events` sends `ready` with the version first. Then it sends `import`, `dream`, `index`,
`config` and `log` events, and a ping comment every 25 seconds.

The settings page's Logs section reads `logs/daemon.log` through `GET /api/logs`. It shows up to
200 recent lines from a 256 KiB tail, oldest first, and refreshes when new log events arrive or
the connection returns. Earlier content is marked as omitted when either limit applies.
History stays in the log file across page reloads and daemon restarts. Application log lines
carry explicit `INFO`, `WARN` or `ERROR` levels and a `Daemon`, `Import`, `Dreaming`, `Views` or
`HTTP` source. The page shows a timestamp, colored level badge and source badge for each line;
unmarked process output has neutral `OUTPUT` and `Process` badges. Individual import failures
include the file path and the redacted error reason in this same log. A log write failure does
not abort an import or the scheduler: it is reported to stderr and the connected Logs page.

## Privacy

- Import stores the text of each event as the session file has it, and a note stores the text
  that the agent wrote. Neither is redacted for now. A setting that turns redaction on is
  planned. Keys, tokens and passwords in a session go into the database, the Markdown views and
  the Dreaming model.
- The error text of a failed import is redacted: private keys, Bearer and Basic credentials,
  `key=value` secrets, the token forms of OpenAI, Anthropic, AWS, GitHub, Slack, Google and npm,
  and passwords in URLs.
- Dreaming sends session events and the shared instruction files of each project, global files
  included, to the model provider that you select. Nothing else leaves the computer. The database
  keeps the text of the shared files as of their last check.
- `forget` deletes the events and the transcript of a session and stops a new import of its file.
  Items keep their other sources. An item that rests only on that session is retired. The item
  history stays.
- `retentionDays` deletes sessions, events and transcripts that are older. The record of the
  source file stays, so an unchanged file is not imported again. Items stay.
