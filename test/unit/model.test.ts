import assert from "node:assert/strict";
import test from "node:test";

import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";

import {
    completeAndParse,
    createDreamingModel,
    emptyUsage,
    parseJsonReply,
    type CompletionResult,
    type DreamingModel,
} from "../../src/dreaming/model.ts";
import { createDreamEnv, FAUX_REF } from "../harness/dreaming.ts";

test("createDreamingModel throws when no model is configured", (t) => {
    const env = createDreamEnv(t);
    env.config.dreaming.model = null;

    assert.throws(
        () => createDreamingModel(env.config.dreaming, env.paths, { models: env.models }),
        /No Dreaming model configured/u,
    );
});

test("createDreamingModel throws for a reference that is not provider/id", (t) => {
    const env = createDreamEnv(t);
    for (const bad of ["no-slash", "/missing-provider", "missing-id/"]) {
        env.config.dreaming.model = bad;
        assert.throws(
            () => createDreamingModel(env.config.dreaming, env.paths, { models: env.models }),
            /must be provider\/id/u,
            bad,
        );
    }
});

test("createDreamingModel throws for a model the registry does not know", (t) => {
    const env = createDreamEnv(t);
    env.config.dreaming.model = "faux-dream/missing";

    assert.throws(
        () => createDreamingModel(env.config.dreaming, env.paths, { models: env.models }),
        /Unknown Dreaming model: faux-dream\/missing/u,
    );
});

test("complete returns the trimmed text and the usage of one call", async (t) => {
    const env = createDreamEnv(t);
    env.faux.setResponses([fauxAssistantMessage([fauxText('  {"ok":'), fauxText("true}  ")])]);
    const model = createDreamingModel(env.config.dreaming, env.paths, { models: env.models });

    const actual = await model.complete("system", "user");

    assert.equal(model.ref, FAUX_REF);
    assert.equal(actual.text, '{"ok":true}');
    assert.equal(actual.usage.calls, 1);
    assert.ok((actual.usage.totalTokens ?? 0) > 0);
});

test("complete fails when the model stops for another reason than stop", async (t) => {
    const env = createDreamEnv(t);
    env.faux.setResponses([
        fauxAssistantMessage("partial", { stopReason: "error", errorMessage: "provider down" }),
    ]);
    const model = createDreamingModel(env.config.dreaming, env.paths, { models: env.models });

    await assert.rejects(model.complete("s", "u"), /ended with error: provider down/u);
});

test("complete fails when the reply has no text", async (t) => {
    const env = createDreamEnv(t);
    env.faux.setResponses([fauxAssistantMessage([fauxText("   ")])]);
    const model = createDreamingModel(env.config.dreaming, env.paths, { models: env.models });

    await assert.rejects(model.complete("s", "u"), /returned no text/u);
});

test("parseJsonReply reads a bare object, a fenced object and an object inside text", () => {
    const expected = { a: 1 };

    assert.deepEqual(parseJsonReply('{"a":1}'), expected);
    assert.deepEqual(parseJsonReply('Here:\n```json\n{"a":1}\n```\nDone.'), expected);
    assert.deepEqual(parseJsonReply('Sure. {"a":1} Hope it helps.'), expected);
});

test("parseJsonReply rejects text without a JSON object", () => {
    for (const bad of ["no json", "[1,2]", "{broken", '"string"', ""]) {
        assert.throws(() => parseJsonReply(bad), /no JSON object/u, bad);
    }
});

function usage(input: number): CompletionResult["usage"] {
    return {
        calls: 1,
        input,
        output: input,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2 * input,
        cost: input,
    };
}

function fakeModel(
    replies: Array<CompletionResult | Error>,
): DreamingModel & { prompts: string[] } {
    const prompts: string[] = [];
    return {
        ref: "fake/model",
        prompts,
        async complete(_system, user) {
            prompts.push(user);
            const reply = replies[Math.min(prompts.length - 1, replies.length - 1)]!;
            if (reply instanceof Error) throw reply;
            return reply;
        },
    };
}

test("completeAndParse repairs a format failure once with the validation error", async () => {
    const model = fakeModel([
        { text: '{"broken":', usage: usage(3) },
        { text: '{"ok":true}', usage: usage(5) },
    ]);
    const accumulated = emptyUsage();
    let calls = 0;

    const actual = await completeAndParse({
        model,
        system: "system",
        user: "original prompt",
        usage: accumulated,
        onCall: () => calls++,
        parse: (text) => parseJsonReply(text),
    });

    assert.deepEqual(actual.value, { ok: true });
    assert.equal(actual.attempts, 2);
    assert.equal(calls, 2);
    assert.equal(model.prompts.length, 2);
    assert.equal(model.prompts[0], "original prompt");
    assert.ok(model.prompts[1]!.startsWith("original prompt\n\n<format_repair>\n"));
    assert.match(model.prompts[1]!, /no JSON object/u);
    assert.match(model.prompts[1]!, /<\/format_repair>$/u);
    assert.deepEqual(actual.usage, { ...usage(3 + 5), calls: 2 });
    assert.deepEqual(accumulated, { ...usage(3 + 5), calls: 2 });
});

test("completeAndParse does not retry a transport failure", async () => {
    const model = fakeModel([new Error("provider down")]);

    await assert.rejects(
        completeAndParse({
            model,
            system: "system",
            user: "prompt",
            parse: (text) => parseJsonReply(text),
        }),
        /provider down/u,
    );
    assert.equal(model.prompts.length, 1);
});

test("completeAndParse stops after the format retry budget and throws the last parse error", async () => {
    const model = fakeModel([
        { text: "first invalid", usage: usage(2) },
        { text: "second invalid", usage: usage(7) },
    ]);
    const accumulated = emptyUsage();

    await assert.rejects(
        completeAndParse({
            model,
            system: "system",
            user: "prompt",
            usage: accumulated,
            parse: (text) => {
                if (text === "second invalid") throw new Error("second failure");
                return parseJsonReply(text);
            },
        }),
        /second failure/u,
    );
    assert.equal(model.prompts.length, 2);
    assert.deepEqual(accumulated, { ...usage(2 + 7), calls: 2 });
});

test("completeAndParse honours maxFormatRetries zero", async () => {
    const model = fakeModel([{ text: "invalid", usage: usage(1) }]);

    await assert.rejects(
        completeAndParse({
            model,
            system: "system",
            user: "prompt",
            maxFormatRetries: 0,
            parse: () => {
                throw new Error("rejected");
            },
        }),
        /rejected/u,
    );
    assert.equal(model.prompts.length, 1);
});
