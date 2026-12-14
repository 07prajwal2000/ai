import type { LanguageModelV4 } from "@ai-sdk/provider";
import { type BlockContext, type ParamValues, param } from "@fluxify/sdk/blocks";
import {
	AISDKError,
	APICallError,
	generateText,
	type ModelMessage,
	Output,
	type StepResult,
	streamText,
	type TextStreamPart,
	type ToolChoice,
	type ToolSet,
} from "ai";
import { errorMessage, validatedSchema } from "./schema";
import { type Tracing, tracedModel, tracesParam } from "./telemetry";

/** the params LLM Call and Agent share */
export const modelParams = {
	llm: param.integration({ kind: "ai", label: "AI integration", required: true }),
	model: param.string({
		label: "Model",
		description: "A model id of the provider. Empty: the integration's default model",
	}),
	system: param.string({ label: "System prompt" }),
	prompt: param.string({ label: "Prompt", description: "Sent as the last user message" }),
	messages: param.js({
		label: "Messages",
		description: "Code that returns AI SDK messages to send before the prompt",
	}),
	outputMode: param.select({ label: "Output", options: ["text", "object"], default: "text" }),
	schema: param.json({
		label: "Object schema",
		description: "The JSON Schema the answer must match",
		default: { type: "object", properties: {} },
		visibleWhen: { outputMode: "object" },
	}),
	sse: param.string({
		label: "SSE handle",
		description: "Streams the answer to a route that called sse.connect: its connection id",
		tab: "Streaming",
	}),
	temperature: param.number({ label: "Temperature", min: 0, max: 2, tab: "Settings" }),
	maxTokens: param.number({ label: "Max output tokens", min: 1, integer: true, tab: "Settings" }),
	topP: param.number({ label: "Top P", min: 0, max: 1, tab: "Settings" }),
	stop: param.array({ label: "Stop sequences", of: "stop sequence", tab: "Settings" }),
	seed: param.number({ label: "Seed", integer: true, tab: "Settings" }),
	fallbackModels: param.array({
		label: "Fallback models",
		description:
			'Tried in order when the model fails with a provider error, 429, 5xx or timeout. Each is a model id of the same integration, or { "llm": integration id, "model": model id }',
		of: "model",
		tab: "Settings",
	}),
	retries: param.number({
		label: "Retries",
		description:
			"Tries again after a failed request (and, on LLM Call, an answer that does not match the schema)",
		default: 2,
		min: 0,
		max: 10,
		integer: true,
		tab: "Settings",
	}),
	recordContent: param.boolean({
		label: "Record content in traces",
		description:
			"Adds prompts, answers and tool arguments to the trace. Off: only names, models and token counts",
		default: false,
		tab: "Settings",
	}),
	traces: tracesParam,
};

export type ModelValues = ParamValues<typeof modelParams>;

/** what the run sends besides the history: `messages`, then `prompt` as a user message */
export function inputMessages(p: ModelValues): ModelMessage[] {
	const list = p.messages ?? [];
	if (!Array.isArray(list)) throw new Error("messages must be a list of AI SDK messages");
	return p.prompt ? [...list, { role: "user", content: p.prompt }] : list;
}

type Extra = {
	messages: ModelMessage[];
	tools?: ToolSet;
	stopWhen?: Parameters<typeof generateText>[0]["stopWhen"];
	toolChoice?: ToolChoice<ToolSet>;
	toolCallConcurrency?: number;
	providerOptions?: Parameters<typeof generateText>[0]["providerOptions"];
	onStepEnd?: (step: StepResult<ToolSet>) => Promise<void>;
	prepareStep?: Parameters<typeof generateText<ToolSet>>[0]["prepareStep"];
	repairToolCall?: Parameters<typeof generateText<ToolSet>>[0]["repairToolCall"];
	toolApproval?: Parameters<typeof generateText<ToolSet>>[0]["toolApproval"];
	signal?: AbortSignal;
};

/** `ctx.signal`, or the same signal as `vars.abortSignal` where only that is set */
const runSignal = (ctx: BlockContext) =>
	ctx.signal ?? (ctx.vars as { abortSignal?: AbortSignal }).abortSignal;

/** whether the next model should try after `error`: provider trouble yes; an abort, a 4xx other than 429 or an SDK validation error no */
export function shouldFailOver(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) return false;
	if (APICallError.isInstance(error)) {
		const s = error.statusCode;
		return s === undefined || s === 408 || s === 429 || s >= 500;
	}
	return !AISDKError.isInstance(error);
}

/**
 * The primary model followed by the fallbacks as one model. A call that fails
 * over moves to the next model with the same prompt (so a tool loop keeps its
 * conversation) and later calls start from the model that worked.
 * ponytail: a stream that fails after it opened is not retried on the next model
 */
function failoverModel(ctx: BlockContext, tracing: Tracing, models: LanguageModelV4[]) {
	let at = 0;
	const causes: string[] = [];
	const attempt = async <T>(
		signal: AbortSignal | undefined,
		call: (m: LanguageModelV4) => PromiseLike<T>,
	) => {
		for (let i = at; ; i++) {
			const extra = i
				? { "fluxify.ai.fallback.index": i, "fluxify.ai.fallback.error": causes[i] }
				: {};
			try {
				const r = await call(tracedModel(ctx, models[i] as LanguageModelV4, tracing, extra));
				at = i;
				return r;
			} catch (error) {
				if (i === models.length - 1 || !shouldFailOver(error, signal)) throw error;
				causes[i + 1] = errorMessage(error);
			}
		}
	};
	const model: LanguageModelV4 = {
		specificationVersion: "v4",
		get provider() {
			return (models[at] as LanguageModelV4).provider;
		},
		get modelId() {
			return (models[at] as LanguageModelV4).modelId;
		},
		supportedUrls: (models[0] as LanguageModelV4).supportedUrls,
		doGenerate: (o) => attempt(o.abortSignal, (m) => m.doGenerate(o)),
		doStream: (o) => attempt(o.abortSignal, (m) => m.doStream(o)),
	};
	/** the model that answered; `index` 0 is the primary */
	const used = () => ({ provider: model.provider, modelId: model.modelId, index: at });
	return { model, used };
}

/** the models a run may use: the integration's, then each fallback (a model id of it, or `{ llm, model }`) */
async function resolveModels(ctx: BlockContext, p: ModelValues) {
	const ai = await ctx.integrations.get<"ai">(p.llm);
	const models = [ai.languageModel(p.model || undefined)];
	for (const f of (p.fallbackModels ?? []) as unknown[]) {
		const entry = typeof f === "string" ? { model: f } : f;
		const { llm, model } = (entry && typeof entry === "object" ? entry : { llm: entry }) as {
			llm?: unknown;
			model?: unknown;
		};
		if ((llm !== undefined && typeof llm !== "string") || typeof (model ?? "") !== "string")
			throw new Error(
				'a fallback model is a model id, or { "llm": integration id, "model": model id }',
			);
		const client = llm ? await ctx.integrations.get<"ai">(llm as typeof p.llm) : ai;
		models.push(client.languageModel((model as string | undefined) || undefined));
	}
	return models;
}

/**
 * One generation (one model call, or a tool loop when `tools` are given):
 * streamed to the SSE handle when one is set, traced per model call.
 */
export async function callModel(ctx: BlockContext, p: ModelValues, tracing: Tracing, extra: Extra) {
	if (!extra.messages.length) throw new Error("set a prompt or messages");
	const { model, used } = failoverModel(ctx, tracing, await resolveModels(ctx, p));
	const signals = [runSignal(ctx), p.sse ? ctx.sse.signal(p.sse) : undefined, extra.signal].filter(
		(s): s is AbortSignal => !!s,
	);
	const abortSignal = signals.length ? AbortSignal.any(signals) : undefined;
	const options = {
		model,
		instructions: p.system || undefined,
		messages: extra.messages,
		tools: extra.tools,
		stopWhen: extra.stopWhen,
		toolChoice: extra.toolChoice,
		toolCallConcurrency: extra.toolCallConcurrency,
		providerOptions: extra.providerOptions,
		onStepEnd: extra.onStepEnd,
		prepareStep: extra.prepareStep,
		repairToolCall: extra.repairToolCall,
		toolApproval: extra.toolApproval,
		temperature: p.temperature,
		maxOutputTokens: p.maxTokens,
		topP: p.topP,
		stopSequences: p.stop?.length ? p.stop.map(String) : undefined,
		seed: p.seed,
		maxRetries: p.retries,
		abortSignal,
		...(p.outputMode === "object" && {
			output: Output.object({ schema: validatedSchema(p.schema, "the object schema") }),
		}),
	};
	if (!p.sse) {
		const r = await generateText(options);
		return {
			text: r.text,
			object: p.outputMode === "object" ? r.output : undefined,
			steps: r.steps,
			usage: r.totalUsage,
			finishReason: r.finishReason,
			messages: r.responseMessages,
			model: used(),
		};
	}
	const r = streamText({ ...options, onError: () => {} });
	for await (const part of r.fullStream) await forward(ctx, p.sse, part);
	abortSignal?.throwIfAborted();
	return {
		text: await r.text,
		object: p.outputMode === "object" ? await r.output : undefined,
		steps: await r.steps,
		usage: await r.totalUsage,
		finishReason: await r.finishReason,
		messages: await r.responseMessages,
		model: used(),
	};
}

/** the stream parts a client sees, as SSE events of the same name */
async function forward(ctx: BlockContext, handle: string, part: TextStreamPart<ToolSet>) {
	const send = (event: string, data: unknown) => ctx.sse.send(handle, data, { event });
	const call = (c: { toolCallId: string; toolName: string }) => ({
		toolCallId: c.toolCallId,
		toolName: c.toolName,
	});
	switch (part.type) {
		case "text-delta":
			return send("text-delta", part.text);
		case "tool-call":
			return send("tool-call", { ...call(part), input: part.input });
		case "tool-result":
			return send("tool-result", { ...call(part), output: part.output });
		case "tool-error":
			return send("tool-error", { ...call(part), error: errorMessage(part.error) });
		case "finish":
			return send("finish", { finishReason: part.finishReason, usage: part.totalUsage });
		case "error":
			throw part.error;
	}
}
