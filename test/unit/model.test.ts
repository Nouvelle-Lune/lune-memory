import assert from "node:assert/strict";
import test from "node:test";

import {
    fauxAssistantMessage,
    fauxProvider,
    createModels,
    fauxText,
    type Api,
    type Model,
} from "@earendil-works/pi-ai";

import {
    completeAndParse,
    createDreamingModel,
    effectiveThinkingLevel,
    EmptyReplyError,
    emptyUsage,
    parseJsonReply,
    supportedThinkingLevels,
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

function chatModel(overrides: Partial<Model<Api>> & Pick<Model<Api>, "reasoning">): Model<Api> {
    return {
        id: "test-model",
        name: "Test Model",
        api: "openai-completions",
        provider: "test",
        baseUrl: "https://example.invalid/v1",
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
        ...overrides,
    };
}

/** Faux registry that records the reasoning level of every call as pi-ai receives it. */
function captureModels(
    ids: string[],
    reasoning: boolean,
    thinkingLevelMap?: Model<Api>["thinkingLevelMap"],
) {
    const faux = fauxProvider({
        provider: "stage-faux",
        models: ids.map((id) => ({ id, reasoning })),
    });
    const models = createModels();
    models.setProvider({
        ...faux.provider,
        getModels: () =>
            faux.provider
                .getModels()
                .map((model) => (thinkingLevelMap ? { ...model, thinkingLevelMap } : model)),
    });
    const reasoningLevels: Array<string | undefined> = [];
    faux.setResponses(
        Array.from({ length: 8 }, () => (_context: unknown, options?: { reasoning?: string }) => {
            reasoningLevels.push(options?.reasoning);
            return fauxAssistantMessage("ok");
        }),
    );
    return { models, reasoningLevels };
}

test("supportedThinkingLevels exposes only off for a model without reasoning", () => {
    const model = chatModel({ reasoning: false });

    assert.deepEqual(supportedThinkingLevels(model), ["off"]);
    assert.equal(effectiveThinkingLevel(model, "high"), "off");
});

test("supportedThinkingLevels follows the thinkingLevelMap of a partial reasoning model", () => {
    const model = chatModel({
        reasoning: true,
        thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", max: "max" },
    });

    assert.deepEqual(supportedThinkingLevels(model), ["off", "low", "high", "max"]);
    assert.equal(effectiveThinkingLevel(model, "max"), "max");
    // medium is unsupported, so clampThinkingLevel searches upward before it goes down.
    assert.equal(effectiveThinkingLevel(model, "medium"), "high");
});

test("effectiveThinkingLevel clamps off upward for an always-on reasoning model", () => {
    const model = chatModel({
        reasoning: true,
        thinkingLevelMap: {
            off: null,
            minimal: null,
            low: "low",
            medium: null,
            high: "high",
            xhigh: null,
            max: null,
        },
    });

    assert.deepEqual(supportedThinkingLevels(model), ["low", "high"]);
    assert.equal(effectiveThinkingLevel(model, "off"), "low");
});

test("createDreamingModel sends the clamped level to an always-on reasoning model", async (t) => {
    const env = createDreamEnv(t);
    const { models, reasoningLevels } = captureModels(["always-on"], true, {
        off: null,
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: null,
    });
    env.config.dreaming.model = "stage-faux/always-on";
    env.config.dreaming.thinking = "off";

    const model = createDreamingModel(env.config.dreaming, env.paths, { models });
    await model.complete("system", "user");

    assert.deepEqual(reasoningLevels, ["low"]);
});

test("createDreamingModel resolves the synthesis model and sends its clamped level", async (t) => {
    const env = createDreamEnv(t);
    const { models, reasoningLevels } = captureModels(["default-1", "synth-1"], true);
    env.config.dreaming.model = "stage-faux/default-1";
    env.config.dreaming.thinking = "medium";
    env.config.dreaming.stages.synthesis = { model: "stage-faux/synth-1", thinking: "max" };

    const model = createDreamingModel(env.config.dreaming, env.paths, {
        stage: "synthesis",
        models,
    });
    await model.complete("system", "user");

    const actual = { ref: model.ref, reasoningLevels };
    assert.deepEqual(actual, {
        ref: "stage-faux/synth-1",
        // A reasoning model without a thinkingLevelMap stops at high, so max clamps to high.
        reasoningLevels: ["high"],
    });
});

test("createDreamingModel inherits the stage model and thinking independently", async (t) => {
    const env = createDreamEnv(t);
    const { models, reasoningLevels } = captureModels(["default-1", "synth-1"], true);
    env.config.dreaming.model = "stage-faux/default-1";
    env.config.dreaming.thinking = "low";

    env.config.dreaming.stages.synthesis = { model: null, thinking: "medium" };
    const inheritsModel = createDreamingModel(env.config.dreaming, env.paths, {
        stage: "synthesis",
        models,
    });
    await inheritsModel.complete("system", "user");

    env.config.dreaming.stages.synthesis = { model: "stage-faux/synth-1", thinking: null };
    const inheritsThinking = createDreamingModel(env.config.dreaming, env.paths, {
        stage: "synthesis",
        models,
    });
    await inheritsThinking.complete("system", "user");

    assert.equal(inheritsModel.ref, "stage-faux/default-1");
    assert.equal(inheritsThinking.ref, "stage-faux/synth-1");
    assert.deepEqual(reasoningLevels, ["medium", "low"]);
});

test("createDreamingModel throws a stage-specific error instead of falling back", (t) => {
    const env = createDreamEnv(t);
    env.config.dreaming.stages.synthesis.model = "faux-dream/missing";

    assert.throws(
        () =>
            createDreamingModel(env.config.dreaming, env.paths, {
                stage: "synthesis",
                models: env.models,
            }),
        /Unknown Dreaming model for synthesis: faux-dream\/missing/u,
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

test("complete throws an EmptyReplyError that keeps the usage when the reply has no text", async (t) => {
    const env = createDreamEnv(t);
    env.faux.setResponses([fauxAssistantMessage([fauxText("   ")])]);
    const model = createDreamingModel(env.config.dreaming, env.paths, { models: env.models });

    await assert.rejects(model.complete("s", "u"), (error: unknown) => {
        assert.ok(error instanceof EmptyReplyError);
        assert.equal(error.message, "Model call returned no text");
        assert.equal(error.usage.calls, 1);
        return true;
    });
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

test("completeAndParse repairs an empty reply with a prompt that has no reply excerpt, and counts its usage", async () => {
    const model = fakeModel([
        new EmptyReplyError(usage(4)),
        { text: '{"ok":true}', usage: usage(6) },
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
    assert.ok(model.prompts[1]!.startsWith("original prompt\n\n<format_repair>\n"));
    assert.match(model.prompts[1]!, /Model call returned no text/u);
    assert.doesNotMatch(model.prompts[1]!, /Previous invalid reply excerpt/u);
    assert.deepEqual(actual.usage, { ...usage(4 + 6), calls: 2 });
    assert.deepEqual(accumulated, { ...usage(4 + 6), calls: 2 });
});

test("completeAndParse throws the EmptyReplyError when the retry budget is zero, and counts its usage", async () => {
    const model = fakeModel([new EmptyReplyError(usage(5))]);
    const accumulated = emptyUsage();

    await assert.rejects(
        completeAndParse({
            model,
            system: "system",
            user: "prompt",
            maxFormatRetries: 0,
            usage: accumulated,
            parse: (text) => parseJsonReply(text),
        }),
        (error: unknown) => error instanceof EmptyReplyError && error.usage.input === 5,
    );
    assert.equal(model.prompts.length, 1);
    assert.deepEqual(accumulated, { ...usage(5), calls: 1 });
});

test("completeAndParse throws the EmptyReplyError when the retry is empty too", async () => {
    const model = fakeModel([new EmptyReplyError(usage(2)), new EmptyReplyError(usage(3))]);
    const accumulated = emptyUsage();

    await assert.rejects(
        completeAndParse({
            model,
            system: "system",
            user: "prompt",
            usage: accumulated,
            parse: (text) => parseJsonReply(text),
        }),
        (error: unknown) => error instanceof EmptyReplyError && error.usage.input === 3,
    );
    assert.equal(model.prompts.length, 2);
    assert.deepEqual(accumulated, { ...usage(2 + 3), calls: 2 });
});
