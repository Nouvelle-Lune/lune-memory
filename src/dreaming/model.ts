import {
    clampThinkingLevel,
    getSupportedThinkingLevels,
    retryAssistantCall,
    type Api,
    type AssistantMessage,
    type Model,
    type Models,
    type ModelThinkingLevel,
} from "@earendil-works/pi-ai";

import { parseModelRef, resolveDreamingStage, type DreamingConfig } from "../core/config.ts";
import type { MemoryPaths } from "../core/paths.ts";
import { THINKING_LEVELS, type DreamingStage, type Thinking } from "../core/types.ts";
import { errorMessage } from "../core/util.ts";
import { loadModelRegistry, type ModelRegistry } from "./providers/registry.ts";

/** Token and cost totals of the model calls of one run. */
export type Usage = Record<string, number>;

export function emptyUsage(): Usage {
    return {
        calls: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: 0,
    };
}

export function addUsage(target: Usage, source: Usage): Usage {
    for (const [key, value] of Object.entries(source)) {
        target[key] = (target[key] ?? 0) + value;
    }
    return target;
}

function usageOf(message: AssistantMessage): Usage {
    const usage = message.usage;
    return {
        calls: 1,
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        totalTokens: usage.totalTokens,
        cost: usage.cost.total,
    };
}

export interface CompletionResult {
    text: string;
    usage: Usage;
}

/**
 * The model stopped normally but returned no text, for example after a long reasoning phase.
 * The error keeps the usage of the call, because the provider still bills it.
 */
export class EmptyReplyError extends Error {
    readonly usage: Usage;

    constructor(usage: Usage) {
        super("Model call returned no text");
        this.name = "EmptyReplyError";
        this.usage = usage;
    }
}

/** One model with the settings of Dreaming. All provider access goes through pi-ai. */
export interface DreamingModel {
    /** `provider/id` of the model. */
    readonly ref: string;
    complete(system: string, user: string, signal?: AbortSignal): Promise<CompletionResult>;
}

export interface ModelOptions {
    /** Model registry. Tests give a registry with the faux provider. */
    models?: Models;
    /** Preloaded registry for one pass so models.json is parsed once across stages. */
    registry?: ModelRegistry;
    /** Pipeline stage whose model and thinking override should be resolved. Defaults to analyzer. */
    stage?: DreamingStage;
}

/** Supported thinking levels of a pi-ai model filtered to the levels lune-memory exposes. */
export function supportedThinkingLevels(model: Model<Api>): Thinking[] {
    const levels = getSupportedThinkingLevels(model).filter((level): level is Thinking =>
        THINKING_LEVELS.includes(level as Thinking),
    );
    return levels.length > 0 ? levels : ["off"];
}

/** Effective thinking level that pi-ai sends after clamping to the model's supported levels. */
export function effectiveThinkingLevel(model: Model<Api>, thinking: Thinking): Thinking {
    const clamped = clampThinkingLevel(model, thinking as ModelThinkingLevel);
    return THINKING_LEVELS.includes(clamped as Thinking) ? (clamped as Thinking) : "off";
}

function reasoningFor(model: Model<Api>, thinking: Thinking) {
    const level = effectiveThinkingLevel(model, thinking);
    return level === "off" ? undefined : level;
}

/**
 * Create the Dreaming model for a stage (or the default analyzer model when omitted). It throws
 * when no model is set, the reference is not `provider/id`, or pi-ai does not know the model.
 */
export function createDreamingModel(
    config: DreamingConfig,
    paths: MemoryPaths,
    options: ModelOptions = {},
): DreamingModel {
    const stage = options.stage ?? "analyzer";
    const resolved = resolveDreamingStage(config, stage);
    const stageSuffix = stage === "analyzer" ? "" : ` for ${stage}`;
    if (!resolved.model) throw new Error(`No Dreaming model configured${stageSuffix}`);
    const parsed = parseModelRef(resolved.model);
    if (!parsed)
        throw new Error(`Dreaming model${stageSuffix} must be provider/id: ${resolved.model}`);
    const registry = options.models
        ? { models: options.models, error: undefined, fileFailed: false }
        : (options.registry ?? loadModelRegistry(paths));
    // Without the settings of a file that failed to load, a provider of pi-ai would send the
    // sessions to its default endpoint instead of the gateway that the file names.
    if (registry.fileFailed) {
        throw new Error(
            `models.json did not load, so Dreaming does not call ${resolved.model}:\n${registry.error}`,
        );
    }
    const models = registry.models;
    const model = models.getModel(parsed.provider, parsed.id);
    if (!model) {
        // A provider of models.json that fails to load is missing, so the cause belongs in the message.
        const cause = registry.error ? `\n${registry.error}` : "";
        throw new Error(`Unknown Dreaming model${stageSuffix}: ${resolved.model}${cause}`);
    }
    const reasoning = reasoningFor(model, resolved.thinking);
    const ref = resolved.model;
    return {
        ref,
        async complete(system, user, signal) {
            const message = await retryAssistantCall(
                () =>
                    models.completeSimple(
                        model,
                        {
                            systemPrompt: system,
                            messages: [{ role: "user", content: user, timestamp: Date.now() }],
                        },
                        { reasoning, signal },
                    ),
                { enabled: true, maxRetries: config.maxRetries, baseDelayMs: 1000 },
                signal,
            );
            if (message.stopReason !== "stop") {
                const reason = message.errorMessage ? `: ${message.errorMessage}` : "";
                throw new Error(`Model call ended with ${message.stopReason}${reason}`);
            }
            const text = message.content
                .map((block) => (block.type === "text" ? block.text : ""))
                .join("")
                .trim();
            if (!text) throw new EmptyReplyError(usageOf(message));
            return { text, usage: usageOf(message) };
        },
    };
}

/**
 * Parse the JSON object of a model reply. The reply can wrap the object in a code fence or put
 * text around it. It throws when no JSON object parses.
 */
export function parseJsonReply(text: string): Record<string, unknown> {
    const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/u.exec(text);
    const candidates = [fenced?.[1], text];
    for (const candidate of candidates) {
        if (!candidate) continue;
        const start = candidate.indexOf("{");
        const end = candidate.lastIndexOf("}");
        if (start < 0 || end <= start) continue;
        try {
            const value: unknown = JSON.parse(candidate.slice(start, end + 1));
            if (value && typeof value === "object" && !Array.isArray(value)) {
                return value as Record<string, unknown>;
            }
        } catch {
            // Try the next candidate.
        }
    }
    throw new Error("Model reply has no JSON object");
}

const REPAIR_EXCERPT_CHARS = 600;

export interface CompleteAndParseOptions<T> {
    model: DreamingModel;
    system: string;
    user: string;
    parse: (text: string) => T;
    signal?: AbortSignal;
    /** Usage accumulator updated after every model call, including failed parse attempts. */
    usage?: Usage;
    /** Invoked before each underlying `model.complete` call. */
    onCall?: () => void;
    /** Format-repair retries after an initial parse or schema failure. Defaults to 1. */
    maxFormatRetries?: number;
}

export interface CompleteAndParseResult<T> {
    value: T;
    usage: Usage;
    attempts: number;
}

function repairPrompt(baseUser: string, error: unknown, previousReply: string): string {
    const safeReply = previousReply
        .trim()
        .slice(0, REPAIR_EXCERPT_CHARS)
        .replace(/<\/format_repair\b/giu, "<\\/format_repair");
    return [
        baseUser,
        "",
        "<format_repair>",
        `Your previous reply failed validation with this error: ${errorMessage(error)}`,
        ...(safeReply ? ["Previous invalid reply excerpt:", safeReply] : []),
        "Return a complete corrected reply that strictly follows the required output format and fixes the error above.",
        "</format_repair>",
    ].join("\n");
}

/**
 * Call the model and parse its reply, retrying parse/validation failures with a targeted
 * `<format_repair>` suffix appended to the user prompt so providers can still reuse prompt cache.
 * An empty reply ({@link EmptyReplyError}) is a format failure too: its usage counts, and it
 * uses the same retry budget. Transport and abort errors from `model.complete` propagate
 * directly without format retries.
 */
export async function completeAndParse<T>(
    options: CompleteAndParseOptions<T>,
): Promise<CompleteAndParseResult<T>> {
    const maxRetries = Math.max(0, options.maxFormatRetries ?? 1);
    const totalUsage = emptyUsage();
    let prompt = options.user;
    for (let attempt = 0; ; attempt++) {
        options.signal?.throwIfAborted();
        options.onCall?.();
        let completion: CompletionResult;
        try {
            completion = await options.model.complete(options.system, prompt, options.signal);
        } catch (error) {
            if (!(error instanceof EmptyReplyError)) throw error;
            addUsage(totalUsage, error.usage);
            if (options.usage) addUsage(options.usage, error.usage);
            options.signal?.throwIfAborted();
            if (attempt >= maxRetries) throw error;
            prompt = repairPrompt(options.user, error, "");
            continue;
        }
        addUsage(totalUsage, completion.usage);
        if (options.usage) addUsage(options.usage, completion.usage);
        options.signal?.throwIfAborted();
        try {
            return {
                value: options.parse(completion.text),
                usage: totalUsage,
                attempts: attempt + 1,
            };
        } catch (error) {
            if (attempt >= maxRetries) throw error;
            prompt = repairPrompt(options.user, error, completion.text);
        }
    }
}
