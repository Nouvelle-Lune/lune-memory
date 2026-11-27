import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkL2Grounding } from "../../src/dreaming/commit.ts";
import { createDreamEnv, type DreamEnv } from "../harness/dreaming.ts";
import { addGroundedItems, addPage, eventRef, PROJECT } from "../harness/synthesis.ts";

function setup(t: Parameters<typeof createDreamEnv>[0]): DreamEnv {
    const env = createDreamEnv(t);
    env.addProject(PROJECT, "Demo");
    return env;
}

function reason(result: ReturnType<typeof checkL2Grounding>): string {
    assert.equal(result.ok, false);
    return result.ok ? "" : result.reason;
}

describe("checkL2Grounding: transitive evidence", () => {
    it("accepts a new wiki that covers three active L3 items with live events", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3);

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: ids,
        });

        assert.deepEqual(actual, { ok: true, trust: "user" });
    });

    it("rejects a new wiki that covers only two items", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 2);

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: ids,
        });

        assert.match(reason(actual), /wiki needs at least 3 covered L3 item/u);
    });

    it("accepts an update of an existing wiki that covers one item", (t) => {
        const env = setup(t);
        const [first, ...rest] = addGroundedItems(env, 4);
        addPage(env, "wiki", "w1", [first!, ...rest]);

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            id: "w1",
            links: [first!],
        });

        assert.equal(actual.ok, true);
    });

    it("rejects an update that covers no L3 item", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3);
        addPage(env, "wiki", "w1", ids);

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            id: "w1",
            links: [],
        });

        assert.match(reason(actual), /needs at least 1 covered L3 item/u);
    });

    it("accepts an index that reaches L3 items through a wiki", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3);
        addPage(env, "wiki", "w1", ids);

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "index",
            links: ["w1"],
        });

        assert.equal(actual.ok, true);
    });

    it("rejects covered items that have no live event", (t) => {
        const env = setup(t);
        for (const id of ["b1", "b2", "b3"]) {
            env.addItem({
                id,
                kind: "decision",
                projectId: PROJECT,
                title: `Bare ${id}`,
                body: "No source.",
                sources: [],
            });
        }

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: ["b1", "b2", "b3"],
        });

        assert.match(reason(actual), /no live evidence/u);
    });

    it("rejects covered items whose cited event no longer exists", (t) => {
        const env = setup(t);
        for (const id of ["g1", "g2", "g3"]) {
            env.addItem({
                id,
                kind: "decision",
                projectId: PROJECT,
                title: `Gone ${id}`,
                body: "Its session is gone.",
                sources: [eventRef(`missing-${id}`)],
            });
        }

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: ["g1", "g2", "g3"],
        });

        assert.match(reason(actual), /no live evidence/u);
    });

    it("rejects covered items whose only events come from lune-memory itself", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3, {
            event: { text: "Memory said so.", memoryDerived: true },
        });

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: ids,
        });

        assert.match(reason(actual), /no live evidence/u);
    });

    it("rejects covered items whose only events come from a project instruction file", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3, {
            event: { text: "AGENTS.md says so.", instructionDerived: true },
        });

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: ids,
        });

        assert.match(reason(actual), /no live evidence/u);
    });

    it("rejects an index that reaches an L3 item only through two wiki hops", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3);
        addPage(env, "wiki", "w1", ids);
        addPage(env, "wiki", "w2", ["w1"]);

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "index",
            links: ["w2"],
        });

        assert.match(reason(actual), /needs at least 1 covered L3 item/u);
    });

    it("does not let a link to another wiki ground a wiki", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3);
        addPage(env, "wiki", "w1", ids);
        addPage(env, "wiki", "w2", ids);

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            id: "w2",
            links: ["w1"],
        });

        assert.match(reason(actual), /needs at least 1 covered L3 item/u);
    });

    it("rejects an update that would create a cycle between two wikis", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3);
        addPage(env, "wiki", "w1", ids);
        addPage(env, "wiki", "w2", [...ids, "w1"]);

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            id: "w1",
            links: [...ids, "w2"],
        });

        assert.match(reason(actual), /would create a cycle/u);
    });

    it("rejects a link to an index page", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3);
        addPage(env, "index", "ix", ids);

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: [...ids, "ix"],
        });

        assert.match(reason(actual), /cannot link to an index/u);
    });

    it("rejects a link to a retired item", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3);
        env.addItem({
            id: "old",
            kind: "decision",
            projectId: PROJECT,
            title: "Old",
            body: "Retired.",
            status: "retired",
            sources: [eventRef("s-d1")],
        });

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: [...ids, "old"],
        });

        assert.match(reason(actual), /link old is not an active item of this project/u);
    });

    it("rejects a link to an item of another project", (t) => {
        const env = setup(t);
        env.addProject("p2", "Other");
        const ids = addGroundedItems(env, 3);
        const [foreign] = addGroundedItems(env, 1, { prefix: "x", projectId: "p2" });

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: [...ids, foreign!],
        });

        assert.match(reason(actual), /is not an active item of this project/u);
    });
});

describe("checkL2Grounding: trust clamp", () => {
    it("allows user trust when every covered item is a user item with a user event", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3, { trust: "user" });

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: ids,
            trust: "user",
        });

        assert.deepEqual(actual, { ok: true, trust: "user" });
    });

    it("clamps a claimed user trust to tool when one covered item is not a user item", (t) => {
        const env = setup(t);
        const users = addGroundedItems(env, 2, { trust: "user" });
        const tools = addGroundedItems(env, 1, { prefix: "t", trust: "tool" });

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: [...users, ...tools],
            trust: "user",
        });

        assert.deepEqual(actual, { ok: true, trust: "tool" });
    });

    it("clamps to tool even when the page does not claim a trust", (t) => {
        const env = setup(t);
        const users = addGroundedItems(env, 2, { trust: "user" });
        const inferred = addGroundedItems(env, 1, { prefix: "i", trust: "inference" });

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: [...users, ...inferred],
        });

        assert.deepEqual(actual, { ok: true, trust: "tool" });
    });

    it("keeps a lower claimed trust", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3, { trust: "user" });

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: ids,
            trust: "inference",
        });

        assert.deepEqual(actual, { ok: true, trust: "inference" });
    });

    it("clamps to the trust that the events support", (t) => {
        const env = setup(t);
        const ids = addGroundedItems(env, 3, {
            trust: "user",
            event: { role: "assistant", text: "The assistant said so." },
        });

        const actual = checkL2Grounding(env.store, {
            projectId: PROJECT,
            kind: "wiki",
            links: ids,
            trust: "user",
        });

        assert.deepEqual(actual, { ok: true, trust: "inference" });
    });
});
