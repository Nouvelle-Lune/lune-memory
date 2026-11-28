import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createDreamEnv, type DreamEnv } from "../harness/dreaming.ts";
import {
    activeWikis,
    addGroundedItems,
    linkEverything,
    planReply,
    plannedTitle,
    PROJECT,
    runSynthesis,
    scriptedModel,
} from "../harness/synthesis.ts";

function setup(t: Parameters<typeof createDreamEnv>[0]): DreamEnv {
    const env = createDreamEnv(t);
    env.addProject(PROJECT, "Demo");
    return env;
}

function rejections(warnings: string[]): string[] {
    return warnings.filter((warning) => warning.startsWith("Rejected wiki "));
}

describe("synthesizeProject: writer failures", () => {
    function twoClusterSetup(env: DreamEnv) {
        const ids = addGroundedItems(env, 6);
        return {
            ids,
            plan: () =>
                planReply([
                    { title: "Alpha", itemIds: ids },
                    { title: "Beta", itemIds: ids },
                ]),
        };
    }

    it("rejects the wiki of a failed writer and commits the other drafts", async (t) => {
        const env = setup(t);
        const { ids, plan } = twoClusterSetup(env);
        const model = scriptedModel({
            planner: plan,
            wiki: (user) => {
                if (plannedTitle(user) === "Beta") throw new Error("boom");
                return { title: "Alpha", body: "Alpha wiki.", links: ids, summary: "Alpha." };
            },
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "ok");
        assert.deepEqual(rejections(result.warnings), ["Rejected wiki Beta: writer failed: boom"]);
        assert.deepEqual(
            activeWikis(env).map((wiki) => wiki.title),
            ["Alpha"],
        );
    });

    it("fails the run with the error of the first cluster when every writer throws", async (t) => {
        const env = setup(t);
        const { plan } = twoClusterSetup(env);
        let betaFailed!: () => void;
        const beta = new Promise<void>((resolve) => (betaFailed = resolve));
        const model = scriptedModel({
            planner: plan,
            wiki: async (user) => {
                if (plannedTitle(user) === "Beta") {
                    betaFailed();
                    throw new Error("error from Beta");
                }
                // Alpha fails after Beta, so the first error in time is not the first cluster.
                await beta;
                throw new Error("error from Alpha");
            },
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model);

        assert.equal(result.status, "failed");
        assert.equal(result.error, "error from Alpha");
        assert.equal(model.called("index").length, 0);
        assert.deepEqual(activeWikis(env), []);
    });

    it("rethrows an abort at once while another writer is still running", async (t) => {
        const env = setup(t);
        const { plan } = twoClusterSetup(env);
        const controller = new AbortController();
        let release!: () => void;
        const blocked = new Promise<void>((resolve) => (release = resolve));
        t.after(() => release());
        const model = scriptedModel({
            planner: plan,
            wiki: async (user) => {
                if (plannedTitle(user) === "Alpha") {
                    await blocked;
                    return { title: "Alpha", body: "Never used.", links: [], summary: "" };
                }
                controller.abort(new Error("stopped by the user"));
                throw new Error("late failure");
            },
            index: linkEverything,
        });

        const { result } = await runSynthesis(env, model, { signal: controller.signal });

        assert.equal(result.status, "failed");
        assert.equal(result.error, "stopped by the user");
        assert.equal(model.called("index").length, 0);
    });
});
