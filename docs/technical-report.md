# Lune Memory: Layered, Evidence-Backed Memory for Coding Agents

**Adding memory to a coding agent usually makes it worse.**

On VibeMemBench, published memory systems — Mem0, A-MEM, MemoryOS, and SimpleMem — all score **below** turning memory off (67.1%). Unverified recall injects stale branch state and speculation that distract the model more than amnesia ever did.

**Lune Memory** (`@lune_99/lune-memory`) treats agent memory as a **curated local filesystem with strict provenance, not a vector cache**. It ingests sessions from **Pi, Claude Code, Codex, and Antigravity**, consolidates them offline via **background Dreaming**, and serves one SQLite-backed project memory with zero vector database and zero cloud lock-in.

---

## Benchmarks & Live Recall

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/lune-memory-benchmark-comparison-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="assets/lune-memory-benchmark-comparison-light.png" />
  <img alt="Lune Memory coding memory benchmarks" src="assets/lune-memory-benchmark-comparison-light.png" />
</picture>

Three architectural takeaways sit behind the chart:

- **Filtering beats naive recall:** Dropping process trivia and surfacing verified multi-step fixes turns VibeMemBench from a net regression into an **18.6-point gain** over no memory.
- **Right before the first edit:** Every system reaches 100% final resolution once failing tests trigger repair loops; Lune Memory leads on **first-pass resolution** because amended specs and constraints enter turn one cleanly.
- **State updates over trivia:** Chronological reconciliation hits **100%** on Knowledge Update and Instruction Following while intentionally trading static schedule extraction for higher signal-to-noise in real codebases.

### Five-Task Live A/B Recall

We ran five paired recall tasks across three production repositories (10 isolated headless Pi sessions, `Claude Sonnet 5.5 high`, `--no-extensions --no-mcp`, zero memory hints, 0/5 control leaks; costs converted from per-turn tokens at `$2/M` input, `$0.10/M` cache read, `$10/M` output):

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/lune-memory-live-ab-recall-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="assets/lune-memory-live-ab-recall-light.png" />
  <img alt="Lune Memory five-task live A/B recall study" src="assets/lune-memory-live-ab-recall-light.png" />
</picture>

Across tasks, mean model turns drop from **20.2 to 12.2** and median wall time drops **4.5x**, splitting cleanly into two regimes:

- **Cross-project recall (T1–T2):** Without memory, the agent crawls sibling repositories, inspects `node_modules`, and writes ad-hoc scripts over raw session logs (**50.0 tool calls**, **$0.380**). Following L1's global directory pointer to the target L2 wiki and L3 notes cuts that to **10.5 tool calls** and **$0.079** (**4.8x cheaper**, **93.0% fewer tokens**).
- **Same-project recall (T3–T5):** Tool counts stay close (**25.3 vs. 26.7**) because L1 instructs the agent to verify live code details against the repo. Reading L2/L3 first still slashes uncached reads by **42%** and output tokens by **61%**, while recovering non-code decisions absent from `git log` — why provider retries ignored native fetch errors, the standing concurrency setting (`8`), and boundaries with external session stores.

---

## Architecture: Progressive Disclosure + Dreaming

Vector memory flattens every past thought into one similarity query. Coding agents work better with explicit layers backed by plain files and offline consolidation:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/lune-memory-architecture-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="assets/lune-memory-architecture-light.png" />
  <img alt="Lune Memory four-layer progressive disclosure and background Dreaming architecture" src="assets/lune-memory-architecture-light.png" />
</picture>

- **Markdown views as the read API:** SQLite (`~/.lune-memory/memory.db`) projects committed changes into read-only `.generations/` folders and atomically flips `~/.lune-memory/views`. Agents inspect L2/L3 with `read` and `rg`. Keeping L4 on the `lune-memory search` CLI instead of an MCP tool prevents skipping curated wikis for raw logs while delivering **6.98 ms p95** FTS5 trigram lookup across 238 sessions (64.6M characters).
- **O(1), cache-friendly startup:** L1 remains static across turns in Pi so provider prompt-prefix caching holds. Regardless of repo count, L1 injects only the active project's rules, live Git branch state, up to 8 Project Map links, and one pointer to `views/global/index.md`.
- **Cross-harness and Git-native:** Read-only adapters handle Pi branch trees, Claude compaction chains, Codex rollbacks, and Antigravity trajectories. Clones and worktrees sharing a remote share project memory while scoping `working_state` per branch; shared `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` files are diff-tracked so memory omits duplicates and retires superseded rules.

---

## Why It Does Not Rot

Writing notes inline splits debugging attention; Dreaming runs after idle with three structural guardrails (leaving only lightweight `note_write` for provisional foreground handoffs):

1. **Lossless signal, stripped noise:** Deterministic projection drops terminal spinners and compacts oversized tool logs (**28% head / 30% error lines / 42% tail**) before any LLM sees them, keeping user messages and ask answers 100% intact.
2. **Accountable reconciliation:** Sequential **80K-char windows** carry `<earlier_windows>` forward so later fixes supersede stale claims. Unhandled `trust: "user"` candidates block event consumption until reconciled; Organizer windows stay bounded (`60` open / `60` related items, `50` sources per branch state) and feed a decoupled L2 Synthesizer — resolving an early dogfooding failure where 814 L3 notes stalled at zero wiki pages.
3. **Non-circular, reversible provenance:** L1 injections, `views/` reads, and `lune-memory search` outputs are flagged non-citable to prevent self-reinforcing hallucination loops; untrusted tool output sits inside per-call nonces; every pass can be rolled back with `lune-memory revert <run>`.

---

## Get Started

Everything runs locally under `~/.lune-memory` via a loopback daemon (`127.0.0.1` + bearer token) on Node 22's built-in SQLite, with two runtime npm dependencies (`fastify`, `mdast-util-from-markdown`), **1,786 tests**, and a read-only `lune-memory web` inspection console.

```bash
npm install -g @lune_99/lune-memory
lune-memory setup claude --install-hook
lune-memory setup codex --install-hook
lune-memory setup antigravity --install-hook
lune-memory setup pi
lune-memory web
```

See the [README](../README.md) and [reference guide](reference.md) for full CLI, MCP, and API documentation.
