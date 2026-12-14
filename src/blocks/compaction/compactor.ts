import { block, handle, param } from "@fluxify/sdk/blocks";
import type { LanguageModel } from "ai";
import { type Strategy, slidingWindow, summarize } from "../../compaction";
import { tracedCompaction, tracedModel, tracesParam, tracingOf } from "../../lib/telemetry";

const summarizing = { strategy: "summarize" } as const;
const sliding = { strategy: "sliding window" } as const;
const running = { operation: "run" } as const;

export default block({
	name: "fluxify/ai/compaction/compactor",
	label: "Compactor",
	description: "Keeps a long conversation inside the model's context window.",
	icon: "./icons/compactor.svg",
	docs: `Shortens a conversation that is getting close to the model's context window: it drops the oldest messages, or replaces them with a summary. Wire it to an **Agent**'s **Compaction** handle, where it runs before every step, or run it on its own before an **LLM Call**.

## When to use it
- Long chats, or agents that take many tool steps, that would otherwise outgrow the context window or get slow and costly.
- **sliding window** is free and instant: it keeps the newest messages. **summarize** keeps the gist of what it drops, at the cost of one model call.
- Wire several to the Agent: they run one after another, in handle order.

## Inputs
| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Operation | No | \`agent\` | \`agent\` hands the Agent a strategy; \`run\` compacts **Messages** now |
| Strategy | No | \`sliding window\` | \`sliding window\` or \`summarize\` |
| Threshold | No | \`0.7\` sliding window, \`0.8\` summarize | Compact once this share of the context window is in use |
| Max messages (sliding window) | No | | Keep at most this many of the newest messages |
| Max tokens (sliding window) | No | Half the context window | Keep the newest messages that fit in about this many tokens |
| Keep steps (summarize) | No | \`3\` | The latest model steps that stay word for word |
| AI integration, Model (summarize) | No | The agent's model | A cheaper model to write the summary. Needed with \`run\` |
| Summary prompt (summarize) | No | A built-in prompt | Instructions for the summary |
| Messages (run) | Yes, to run | | Code that returns the AI SDK messages to compact |
| Context window (run) | No | \`128000\` | The model's context window, in tokens |
| Record content in traces (summarize) | No | Off | Adds the summary call's messages and answer to the trace |
| Traces destination | No | | An observability integration that also gets this block's trace steps |

## Outputs
| Handle | When | Output |
| :--- | :--- | :--- |
| \`source\` | agent | The strategy, for the Agent's **Compaction** handle |
| \`source\` | run | \`{ messages, event, persist }\` |

- \`messages\` is the compacted list, or the same list when nothing was over the threshold.
- \`event\` says what happened: \`{ type: "compaction", strategy, before, after, ... }\`, or \`null\`.
- \`persist\` holds a summary to save with **Memory**'s **Summary**, \`[]\` when there is none.

## Example
\`\`\`
Agent ── compaction → Compactor (Strategy: summarize, Model: gpt-4o-mini)
      └ memory     → Memory (Thread id: js:getRequestBody().chatId)
\`\`\`

Before an LLM Call:

\`\`\`
Memory (load) → Compactor (run, Messages: return input, AI integration: openai)
              → LLM Call (Messages: return input.messages, Prompt: …)
\`\`\`

## How it behaves
- It runs before every step of the Agent, and only acts once the threshold is reached. The token count is the last model call's usage, or an estimate of about four characters a token.
- It never drops a system message or the latest user message, and never splits a tool call from its result. A result that would, or a strategy that fails, leaves the conversation as it was and records the error in the event.
- The Agent sends the compacted messages to the model from then on. What it saves to **Memory** is unchanged: every message, plus the summary, flagged, so the next load can start from it.
- Each compaction shows in the step's \`compactions\` (On step, the SSE \`step\` event, \`steps\`) and as a \`compaction <strategy>\` step in the trace.
- A **Traces destination** also gets this block's steps: the compaction with \`run\`, and a summary call by its own **AI integration**. On an Agent, the compaction step goes to the Agent's destination.

## Related blocks
- **Agent**: runs it through its **Compaction** handle.
- **Custom Compaction**: your own strategy, from a chain or code.
- **Memory**: stores the summary and loads from it.`,
	// the output holds functions, which only a sync call can pass on
	invoke: ["sync"],
	permissions: { integrations: ["ai", "observability"] },
	params: {
		operation: param.select({
			label: "Operation",
			description: "agent: wired to an Agent's Compaction handle. run: compacts Messages now",
			options: ["agent", "run"],
			default: "agent",
		}),
		strategy: param.select({
			label: "Strategy",
			options: ["sliding window", "summarize"],
			default: "sliding window",
		}),
		threshold: param.number({
			label: "Threshold",
			description:
				"Compact once this share of the context window is in use. Empty: 0.7, or 0.8 to summarize",
			min: 0,
			max: 1,
		}),
		maxMessages: param.number({
			label: "Max messages",
			min: 1,
			integer: true,
			visibleWhen: sliding,
		}),
		maxTokens: param.number({
			label: "Max tokens",
			description: "Empty: half the context window",
			min: 1,
			integer: true,
			visibleWhen: sliding,
		}),
		keepSteps: param.number({
			label: "Keep steps",
			default: 3,
			min: 0,
			integer: true,
			visibleWhen: summarizing,
		}),
		llm: param.integration({
			kind: "ai",
			label: "AI integration",
			description: "Writes the summary. Empty: the agent's model",
			visibleWhen: summarizing,
		}),
		model: param.string({
			label: "Model",
			description: "Empty: the integration's default model",
			visibleWhen: summarizing,
		}),
		prompt: param.string({ label: "Summary prompt", visibleWhen: summarizing }),
		messages: param.js({
			label: "Messages",
			description: "Code that returns the AI SDK messages to compact",
			visibleWhen: running,
		}),
		contextWindow: param.number({
			label: "Context window",
			default: 128_000,
			min: 1,
			integer: true,
			visibleWhen: running,
		}),
		recordContent: param.boolean({
			label: "Record content in traces",
			description:
				"Adds the summary call's messages and answer to the trace. Off: only names, models and token counts",
			default: false,
			visibleWhen: summarizing,
		}),
		// the Compactor has no Settings tab
		traces: { ...tracesParam, tab: undefined },
	},
	handles: { out: [handle.out("source")] },
	async run({ params: p, ctx }) {
		const tracing = await tracingOf(ctx, p);
		let model: LanguageModel | undefined;
		if (p.strategy === "summarize" && p.llm) {
			const ai = await ctx.integrations.get<"ai">(p.llm);
			model = tracedModel(ctx, ai.languageModel(p.model || undefined), tracing);
		}
		const threshold = p.threshold ?? undefined;
		const strategy: Strategy =
			p.strategy === "summarize"
				? summarize({ threshold, model, keepSteps: p.keepSteps, prompt: p.prompt || undefined })
				: slidingWindow({ threshold, maxMessages: p.maxMessages, maxTokens: p.maxTokens });
		if (p.operation === "agent") return { output: strategy };
		const messages = p.messages ?? [];
		if (!Array.isArray(messages)) throw new Error("messages must be a list of AI SDK messages");
		if (p.strategy === "summarize" && !model)
			throw new Error("set an AI integration to summarize outside an Agent");
		const input = {
			messages,
			contextWindow: p.contextWindow,
			state: undefined,
			// only summarize asks a model, and it has its own here
			model: model as LanguageModel,
			signal: ctx.signal,
		};
		const r = await tracedCompaction(ctx, strategy, input, tracing);
		return { output: { messages: r.messages, event: r.event ?? null, persist: r.persist ?? [] } };
	},
});
