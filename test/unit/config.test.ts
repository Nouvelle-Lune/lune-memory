import assert from "node:assert/strict";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
    defaultConfig,
    hasAnyDreamingModel,
    loadConfig,
    memoryHome,
    normalizeConfig,
    parseModelRef,
    resolveDreamingStage,
    saveConfig,
} from "../../src/core/config.ts";
import { memoryPaths, transcriptFile } from "../../src/core/paths.ts";
import { firstSentence, lineCount, safeSegment, slugify } from "../../src/core/util.ts";
import { makeTempDir, removeDir } from "../harness/ingest.ts";

const ENV_KEYS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "LUNE_MEMORY_HOME"] as const;

describe("config", () => {
    let dir: string;
    const saved: Record<string, string | undefined> = {};

    beforeEach(() => {
        dir = makeTempDir();
        for (const key of ENV_KEYS) {
            saved[key] = process.env[key];
            delete process.env[key];
        }
    });
    afterEach(() => {
        for (const key of ENV_KEYS) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
        removeDir(dir);
    });

    describe("defaultConfig", () => {
        it("uses the home defaults when no env override is set", () => {
            const actual = defaultConfig("/home/u", {});
            assert.equal(actual.harnesses.pi.root, join("/home/u", ".pi", "agent", "sessions"));
            assert.equal(actual.harnesses.claude.root, join("/home/u", ".claude", "projects"));
            assert.equal(actual.harnesses.codex.root, join("/home/u", ".codex", "sessions"));
            assert.equal(actual.harnesses.claude.enabled, false);
            assert.equal(actual.dreaming.maxWindowsPerSession, 4);
        });

        it("follows CLAUDE_CONFIG_DIR and CODEX_HOME", () => {
            const actual = defaultConfig("/home/u", {
                CLAUDE_CONFIG_DIR: "/cfg/claude",
                CODEX_HOME: "/cfg/codex",
            });
            assert.equal(actual.harnesses.claude.root, join("/cfg/claude", "projects"));
            assert.equal(actual.harnesses.codex.root, join("/cfg/codex", "sessions"));
        });

        it("ignores blank overrides", () => {
            const actual = defaultConfig("/home/u", { CLAUDE_CONFIG_DIR: "  ", CODEX_HOME: "" });
            assert.equal(actual.harnesses.claude.root, join("/home/u", ".claude", "projects"));
            assert.equal(actual.harnesses.codex.root, join("/home/u", ".codex", "sessions"));
        });
    });

    describe("normalizeConfig", () => {
        it("returns the defaults for input that is not an object", () => {
            const expected = defaultConfig(dir);
            assert.deepEqual(normalizeConfig("nope", dir), expected);
            assert.deepEqual(normalizeConfig(null, dir), expected);
            assert.deepEqual(normalizeConfig([1], dir), expected);
        });

        it("resets invalid values to the defaults and keeps valid ones", () => {
            const base = defaultConfig(dir);
            const actual = normalizeConfig(
                {
                    importSeconds: 1,
                    autoStart: "yes",
                    retentionDays: -5,
                    generations: 99,
                    dreaming: {
                        thinking: "bogus",
                        model: "no-slash",
                        concurrency: 99,
                        maxAttempts: 0,
                        idleHours: "6",
                        historyDays: 0,
                        maxRetries: 4.7,
                        maxWindowsPerSession: 99,
                    },
                    harnesses: { claude: { enabled: true, root: "   " }, pi: { enabled: "x" } },
                },
                dir,
            );
            assert.equal(actual.importSeconds, base.importSeconds);
            assert.equal(actual.autoStart, base.autoStart);
            assert.equal(actual.retentionDays, base.retentionDays);
            assert.equal(actual.generations, base.generations);
            assert.equal(actual.dreaming.thinking, base.dreaming.thinking);
            assert.equal(actual.dreaming.model, null);
            assert.equal(actual.dreaming.concurrency, base.dreaming.concurrency);
            assert.equal(actual.dreaming.maxAttempts, base.dreaming.maxAttempts);
            assert.equal(actual.dreaming.idleHours, base.dreaming.idleHours);
            // 0 is a valid history limit and means no limit.
            assert.equal(actual.dreaming.historyDays, 0);
            assert.equal(actual.dreaming.maxRetries, 4);
            assert.equal(actual.dreaming.maxWindowsPerSession, base.dreaming.maxWindowsPerSession);
            assert.equal(actual.harnesses.claude.enabled, true);
            assert.equal(actual.harnesses.claude.root, base.harnesses.claude.root);
            assert.equal(actual.harnesses.pi.enabled, false);
        });

        it("clamps and normalizes dreaming.maxWindowsPerSession across bounds 1..16", () => {
            const base = defaultConfig(dir).dreaming.maxWindowsPerSession;
            assert.equal(
                normalizeConfig({ dreaming: { maxWindowsPerSession: 1 } }, dir).dreaming
                    .maxWindowsPerSession,
                1,
            );
            assert.equal(
                normalizeConfig({ dreaming: { maxWindowsPerSession: 16 } }, dir).dreaming
                    .maxWindowsPerSession,
                16,
            );
            assert.equal(
                normalizeConfig({ dreaming: { maxWindowsPerSession: 6.9 } }, dir).dreaming
                    .maxWindowsPerSession,
                6,
            );
            for (const invalid of [0, -2, 17, "4", null, Number.NaN]) {
                assert.equal(
                    normalizeConfig({ dreaming: { maxWindowsPerSession: invalid } }, dir).dreaming
                        .maxWindowsPerSession,
                    base,
                );
            }
        });

        it("expands ~ in a harness root with the given home", () => {
            const actual = normalizeConfig({ harnesses: { codex: { root: "~/rollouts" } } }, dir);
            assert.equal(actual.harnesses.codex.root, join(dir, "rollouts"));
        });
    });

    describe("dreaming stage overrides", () => {
        it("initializes every upper stage override to null", () => {
            const actual = defaultConfig(dir).dreaming.stages;

            assert.deepEqual(actual, {
                organizer: { model: null, thinking: null },
                global: { model: null, thinking: null },
                synthesis: { model: null, thinking: null },
            });
        });

        it("accepts max for the default and for each stage thinking level", () => {
            const actual = normalizeConfig(
                {
                    dreaming: {
                        thinking: "max",
                        stages: {
                            organizer: { thinking: "max" },
                            global: { thinking: "max" },
                            synthesis: { thinking: "max" },
                        },
                    },
                },
                dir,
            ).dreaming;

            assert.equal(actual.thinking, "max");
            assert.equal(actual.stages.organizer.thinking, "max");
            assert.equal(actual.stages.global.thinking, "max");
            assert.equal(actual.stages.synthesis.thinking, "max");
        });

        it("keeps valid overrides and resets invalid stage values to null", () => {
            const actual = normalizeConfig(
                {
                    dreaming: {
                        stages: {
                            organizer: { model: "  acme/one  ", thinking: "high" },
                            global: { model: "no-slash", thinking: "extreme" },
                            synthesis: { model: "missing/", thinking: "max" },
                        },
                    },
                },
                dir,
            ).dreaming.stages;

            assert.deepEqual(actual, {
                organizer: { model: "acme/one", thinking: "high" },
                global: { model: null, thinking: null },
                synthesis: { model: null, thinking: "max" },
            });
        });

        it("resets every stage model that is not provider/id", () => {
            for (const bad of ["no-slash", "/missing", "missing/"]) {
                const actual = normalizeConfig(
                    { dreaming: { stages: { organizer: { model: bad } } } },
                    dir,
                ).dreaming.stages.organizer;

                assert.deepEqual(actual, { model: null, thinking: null }, bad);
            }
        });

        it("preserves a legacy config that omits stages", () => {
            const actual = normalizeConfig(
                { dreaming: { model: "acme/one", thinking: "high" } },
                dir,
            );

            assert.equal(actual.dreaming.model, "acme/one");
            assert.deepEqual(actual.dreaming.stages, defaultConfig(dir).dreaming.stages);
        });
    });

    describe("resolveDreamingStage and hasAnyDreamingModel", () => {
        function baseConfig() {
            const config = defaultConfig(dir);
            config.dreaming.model = "acme/default";
            config.dreaming.thinking = "low";
            return config;
        }

        it("resolves the analyzer from the default without inheritance", () => {
            const actual = resolveDreamingStage(baseConfig().dreaming, "analyzer");

            assert.deepEqual(actual, {
                stage: "analyzer",
                model: "acme/default",
                thinking: "low",
                modelInherited: false,
                thinkingInherited: false,
            });
        });

        it("resolves upper stages with independent model and thinking inheritance", () => {
            const config = baseConfig();
            config.dreaming.stages.organizer = { model: "acme/organizer", thinking: null };
            config.dreaming.stages.global = { model: null, thinking: "high" };
            config.dreaming.stages.synthesis = { model: "acme/synthesis", thinking: "max" };

            assert.deepEqual(resolveDreamingStage(config.dreaming, "organizer"), {
                stage: "organizer",
                model: "acme/organizer",
                thinking: "low",
                modelInherited: false,
                thinkingInherited: true,
            });
            assert.deepEqual(resolveDreamingStage(config.dreaming, "global"), {
                stage: "global",
                model: "acme/default",
                thinking: "high",
                modelInherited: true,
                thinkingInherited: false,
            });
            assert.deepEqual(resolveDreamingStage(config.dreaming, "synthesis"), {
                stage: "synthesis",
                model: "acme/synthesis",
                thinking: "max",
                modelInherited: false,
                thinkingInherited: false,
            });
        });

        it("reports whether the default or any override has a model", () => {
            const none = baseConfig();
            none.dreaming.model = null;
            assert.equal(hasAnyDreamingModel(none.dreaming), false);

            assert.equal(hasAnyDreamingModel(baseConfig().dreaming), true);

            const onlyStage = baseConfig();
            onlyStage.dreaming.model = null;
            onlyStage.dreaming.stages.synthesis.model = "acme/synthesis";
            assert.equal(hasAnyDreamingModel(onlyStage.dreaming), true);
        });
    });

    describe("loadConfig and saveConfig", () => {
        it("returns the defaults when the file does not exist", () => {
            process.env.CLAUDE_CONFIG_DIR = join(dir, "claude-cfg");
            const actual = loadConfig(join(dir, "missing.json"));
            assert.equal(actual.harnesses.claude.root, join(dir, "claude-cfg", "projects"));
        });

        it("round trips a saved config and writes it with mode 0600", () => {
            const path = join(dir, "nested", "config.json");
            const expected = defaultConfig(dir);
            expected.harnesses.pi = { enabled: true, root: join(dir, "pi") };
            expected.dreaming.model = "anthropic/claude-sonnet-4-5";
            expected.dreaming.historyDays = 0;
            saveConfig(path, expected);
            assert.equal(statSync(path).mode & 0o777, 0o600);
            const actual = loadConfig(path);
            assert.deepEqual(actual.harnesses.pi, expected.harnesses.pi);
            assert.equal(actual.dreaming.model, expected.dreaming.model);
            assert.equal(actual.dreaming.historyDays, 0);
        });

        it("round trips Dreaming stage overrides", () => {
            const path = join(dir, "config.json");
            const expected = defaultConfig(dir);
            expected.dreaming.model = "acme/default";
            expected.dreaming.thinking = "max";
            expected.dreaming.stages.organizer = { model: "acme/organizer", thinking: null };
            expected.dreaming.stages.global = { model: null, thinking: "high" };
            expected.dreaming.stages.synthesis = { model: "acme/synthesis", thinking: "medium" };

            saveConfig(path, expected);

            const actual = loadConfig(path);
            assert.deepEqual(actual.dreaming.stages, expected.dreaming.stages);
        });

        it("throws a readable error for invalid JSON", () => {
            const path = join(dir, "config.json");
            writeFileSync(path, "{ not json");
            assert.throws(() => loadConfig(path), /Cannot read/u);
        });
    });

    it("memoryHome prefers LUNE_MEMORY_HOME", () => {
        assert.equal(memoryHome({ LUNE_MEMORY_HOME: " /x/mem " }), "/x/mem");
        assert.ok(memoryHome({}).endsWith(".lune-memory"));
    });

    it("parseModelRef splits on the first slash only", () => {
        assert.deepEqual(parseModelRef("openrouter/meta/llama"), {
            provider: "openrouter",
            id: "meta/llama",
        });
        assert.equal(parseModelRef("/x"), null);
        assert.equal(parseModelRef("x/"), null);
        assert.equal(parseModelRef("plain"), null);
    });
});

describe("paths and util helpers", () => {
    it("builds transcript paths with safe segments and an unassigned bucket", () => {
        const paths = memoryPaths("/m");
        assert.equal(paths.db, join("/m", "memory.db"));
        assert.equal(
            transcriptFile(paths, null, "pi", "a/b"),
            join("/m", "transcripts", "_unassigned", "pi", "a_b.md"),
        );
    });

    it("safeSegment removes separators and leading dots", () => {
        assert.equal(safeSegment("../etc/passwd"), "__etc_passwd");
        assert.equal(safeSegment(""), "_");
    });

    it("slugify, firstSentence and lineCount behave on edge input", () => {
        assert.equal(slugify("Hello, World!"), "hello-world");
        assert.equal(slugify("!!!"), "item");
        assert.equal(firstSentence("One. Two."), "One.");
        assert.equal(lineCount("a\nb\n"), 2);
        assert.equal(lineCount(""), 0);
    });

    it("creates parent folders for the saved config", () => {
        // Guards the folder mode that writeFileAtomic promises.
        const dir = makeTempDir();
        try {
            mkdirSync(join(dir, "x"));
            const path = join(dir, "x", "y", "config.json");
            saveConfig(path, defaultConfig(dir));
            assert.equal(statSync(join(dir, "x", "y")).mode & 0o777, 0o700);
        } finally {
            removeDir(dir);
        }
    });
});
