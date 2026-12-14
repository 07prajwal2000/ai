import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { type BlockContext, type IntegrationId, param } from "@fluxify/sdk/blocks";
import { type LanguageModelMiddleware, wrapLanguageModel } from "ai";
import { type CompactionInput, runCompaction, type Strategy } from "../compaction";
import type { Decision } from "./approval";

// Span names and attributes follow the OpenTelemetry GenAI semantic conventions.
// Prompts, answers, tool arguments and results are only recorded with `record`.
// A span given a `tracer` also goes to the block's Traces destination.

type Attrs = Record<string, string | number | boolean | string[] | undefined>;
type CallOptions = Parameters<LanguageModelV4["doGenerate"]>[0];
type Usage = { inputTokens: { total?: number }; outputTokens: { total?: number } };

const json = (value: unknown) => JSON.stringify(value);

/** what a run records and where else its spans go; see `tracingOf` */
export type Tracing = {
	record: boolean;
	tracer?: NonNullable<Parameters<BlockContext["span"]>[2]>["tracer"];
};

/** the param of LLM Call, Agent and Compactor */
export const tracesParam = param.integration({
	kind: "observability",
	tags: ["traces"],
	label: "Traces destination",
	description:
		"Also sends this block's trace steps to this destination. Empty: only the run's trace and the project's destination",
	tab: "Settings",
});

/** a block's trace settings; call once per run */
export const tracingOf = async (
	ctx: BlockContext,
	p: { recordContent: boolean; traces?: IntegrationId<"observability"> },
): Promise<Tracing> => ({
	record: p.recordContent,
	tracer: p.traces ? await ctx.telemetry.tracer(p.traces) : undefined,
});

function requestAttributes(model: LanguageModelV4, o: CallOptions, record: boolean): Attrs {
	return {
		"gen_ai.operation.name": "chat",
		"gen_ai.provider.name": model.provider,
		"gen_ai.request.model": model.modelId,
		"gen_ai.request.temperature": o.temperature,
		"gen_ai.request.max_tokens": o.maxOutputTokens,
		"gen_ai.request.top_p": o.topP,
		"gen_ai.request.seed": o.seed,
		"gen_ai.request.stop_sequences": o.stopSequences,
		"gen_ai.output.type": o.responseFormat?.type === "json" ? "json" : "text",
		...(record && { "gen_ai.input.messages": json(o.prompt) }),
	};
}

function responseAttributes(
	r: {
		finishReason: { unified: string };
		usage: Usage;
		response?: { id?: string; modelId?: string };
	},
	content: unknown,
	record: boolean,
): Attrs {
	return {
		"gen_ai.response.id": r.response?.id,
		"gen_ai.response.model": r.response?.modelId,
		"gen_ai.response.finish_reasons": [r.finishReason.unified],
		"gen_ai.usage.input_tokens": r.usage.inputTokens.total,
		"gen_ai.usage.output_tokens": r.usage.outputTokens.total,
		...(record && { "gen_ai.output.messages": json(content) }),
	};
}

/** `ctx.span` without `undefined` values, which the SDK leaves out anyway */
const clean = (attrs: Attrs) =>
	Object.fromEntries(Object.entries(attrs).filter(([, v]) => v !== undefined)) as Record<
		string,
		string | number | boolean | string[]
	>;

/**
 * The model with one `chat <model>` span per call (each step of a tool loop is
 * one call). A stream's span ends when the stream does.
 */
export function tracedModel(
	ctx: BlockContext,
	model: LanguageModelV4,
	{ record, tracer }: Tracing,
	extra: Attrs = {},
): LanguageModelV4 {
	const name = `chat ${model.modelId}`;
	const middleware: LanguageModelMiddleware = {
		wrapGenerate: ({ doGenerate, params }) =>
			ctx.span(
				name,
				async (span) => {
					const r = await doGenerate();
					span.setAttributes(clean(responseAttributes(r, r.content, record)));
					return r;
				},
				{ attributes: clean({ ...requestAttributes(model, params, record), ...extra }), tracer },
			),
		wrapStream: ({ doStream, params }) =>
			new Promise((resolve, reject) => {
				ctx
					.span(
						name,
						async (span) => {
							const result = await doStream();
							let text = "";
							const calls: unknown[] = [];
							let response: { id?: string; modelId?: string } = {};
							// ponytail: a stream the caller abandons never flushes, so its span stays open
							return new Promise<void>((done, fail) => {
								const stream = result.stream.pipeThrough(
									new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
										transform(part, out) {
											if (part.type === "text-delta") text += part.delta;
											else if (part.type === "tool-call") calls.push(part);
											else if (part.type === "response-metadata") response = part;
											else if (part.type === "error") fail(part.error);
											else if (part.type === "finish") {
												const content = [...(text ? [{ type: "text", text }] : []), ...calls];
												span.setAttributes(
													clean(responseAttributes({ ...part, response }, content, record)),
												);
											}
											out.enqueue(part);
										},
										flush: () => done(),
									}),
								);
								resolve({ ...result, stream });
							});
						},
						{
							attributes: clean({ ...requestAttributes(model, params, record), ...extra }),
							tracer,
						},
					)
					// before the stream opened this rejects the call; after, the stream itself carries the error
					.catch(reject);
			}),
	};
	return wrapLanguageModel({ model, middleware });
}

/**
 * runs one tool call in an `execute_tool <name>` span; `attributes` adds what the
 * result says. A held or rejected call gets a span too, but has no result.
 */
export function toolSpan<T>(
	ctx: BlockContext,
	tool: { name: string; description?: string },
	call: { toolCallId: string; input: unknown; approval?: Decision },
	{ record, tracer }: Tracing,
	fn: () => Promise<T>,
	attributes?: (result: T) => Attrs,
): Promise<T> {
	return ctx.span(
		`execute_tool ${tool.name}`,
		async (span) => {
			const result = await fn();
			if (attributes) span.setAttributes(clean(attributes(result)));
			if (record && (call.approval?.decision ?? "approved") === "approved")
				span.setAttributes({ "gen_ai.tool.call.result": json(result) ?? "null" });
			return result;
		},
		{
			tracer,
			attributes: clean({
				"gen_ai.operation.name": "execute_tool",
				"gen_ai.tool.name": tool.name,
				"gen_ai.tool.type": "function",
				"gen_ai.tool.description": tool.description || undefined,
				"gen_ai.tool.call.id": call.toolCallId,
				...(record && { "gen_ai.tool.call.arguments": json(call.input) }),
				"fluxify.tool.approval": call.approval?.decision,
				"fluxify.tool.approval.reason": call.approval?.reason,
			}),
		},
	);
}

/** attributes of a whole run: total tokens and how it ended */
export const runAttributes = (r: {
	finishReason: string;
	usage: { inputTokens?: number; outputTokens?: number };
}) =>
	clean({
		"gen_ai.response.finish_reasons": [r.finishReason],
		"gen_ai.usage.input_tokens": r.usage.inputTokens,
		"gen_ai.usage.output_tokens": r.usage.outputTokens,
	});

/** one compaction in a `compaction <strategy>` span, with what it did */
export function tracedCompaction(
	ctx: BlockContext,
	strategy: Strategy,
	input: CompactionInput,
	{ tracer }: Tracing,
) {
	return ctx.span(
		`compaction ${strategy.name}`,
		async (span) => {
			const r = await runCompaction(strategy, input);
			span.setAttributes(
				clean({
					"fluxify.compaction.compacted": r.messages !== input.messages,
					"fluxify.compaction.tokens_before": r.event?.before,
					"fluxify.compaction.tokens_after": r.event?.after,
					"fluxify.compaction.error": r.event?.error,
				}),
			);
			return r;
		},
		{ attributes: { "fluxify.compaction.strategy": strategy.name }, tracer },
	);
}
