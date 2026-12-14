import { block, handle, param } from "@fluxify/sdk/blocks";
import {
	hasToolCall,
	isStepCount,
	type ModelMessage,
	type PrepareStepFunction,
	type SingleToolApprovalFunction,
	type StepResult,
	type ToolSet,
	tool,
} from "ai";
import { type CompactionEvent, isStrategy, pipeline, type Strategy } from "../../compaction";
import {
	answersLast,
	approvalState,
	type Decision,
	decide,
	stripApprovals,
} from "../../lib/approval";
import type { MemoryRequest, StepEvent } from "../../lib/memory";
import { callModel, inputMessages, modelParams } from "../../lib/model";
import { errorMessage, validatedSchema } from "../../lib/schema";
import { runAttributes, toolSpan, tracedCompaction, tracingOf } from "../../lib/telemetry";
import { flattenTools } from "../../lib/tools";
import { lazySupport } from "./lazy";

const stepEvent = (s: StepResult<ToolSet>): StepEvent => ({
	stepNumber: s.stepNumber,
	text: s.text,
	toolCalls: s.toolCalls.map(({ toolCallId, toolName, input }) => ({
		toolCallId,
		toolName,
		input,
	})),
	toolResults: s.toolResults.map(({ toolCallId, toolName, output }) => ({
		toolCallId,
		toolName,
		output,
	})),
	toolErrors: s.content.flatMap((c) =>
		c.type === "tool-error"
			? [{ toolCallId: c.toolCallId, toolName: c.toolName, error: errorMessage(c.error) }]
			: [],
	),
	finishReason: s.finishReason,
	usage: s.usage,
});

export default block({
	name: "fluxify/ai/agent",
	label: "Agent",
	description: "A model that calls the tools wired to it until it has an answer.",
	icon: "./icons/agent.svg",
	shape: "wide",
	docs: `Runs a model in a loop: the model may call the tools wired to **Tools**, sees their results, and goes on until it answers, a stop condition is met, or it runs out of steps.

## When to use it
- A task that needs data or actions the model does not have: look up an order, search docs, create a ticket.
- A chat assistant that remembers the conversation: wire a **Memory** block to **Memory**.
- A long conversation or many tool steps: wire a **Compactor** to **Compaction** to stay inside the context window.
- One model call with no tools is simpler with **LLM Call**.

## Inputs
Everything **LLM Call** takes (AI integration, Model, System prompt, Prompt, Messages, Output, Object schema, SSE handle and the Settings tab), plus:

| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Agent name (Settings tab) | No | | Names the run's trace step \`invoke_agent <name>\`, to tell agents apart |
| Max steps (Tools tab) | No | \`10\` | The most model calls in one run. Each step is one call, plus the tools it asked for |
| Stop on tools (Tools tab) | No | | Tool names: the run ends right after one of them was called |
| Tool choice (Tools tab) | No | \`auto\` | \`auto\` lets the model choose, \`required\` makes it call a tool every step, \`none\` turns tools off |
| Parallel tool calls (Tools tab) | No | On | Off: the model is asked for one tool call at a time, and calls run one after another |
| Max loaded tools (Tools tab) | No | \`20\` | With **Lazy Tools**: the most tools one run may load |
| **Tools** (bottom left) | No | | **Tool**, **MCP Tools** and **Lazy Tools** blocks, as many as you like |
| **Memory** (bottom right) | No | | A **Memory** block, or any chain that loads and saves messages |
| **On step** (top right) | No | | A chain that runs after every step with the step's details |
| **On approval** (right) | No | | A chain that runs when the run holds calls for approval, with \`{ pending }\`: notify someone |
| Context window (Settings tab) | No | \`128000\` | The model's context window in tokens. Compaction thresholds are a share of it |
| **Compaction** (top left) | No | | **Compactor** and **Custom Compaction** blocks. Several run one after another, in handle order |

## Outputs
| Handle | When | Output |
| :--- | :--- | :--- |
| \`success\` | The run finished | \`{ status, text, object, steps, usage, finishReason, model, response: { messages } }\` |
| \`success\` | A tool call waits for approval | The same, with \`status: "awaiting_approval"\` and \`pending\` |
| \`failure\` | The model, the memory chain or the On step or On approval chain failed, or the run was stopped | The error message |
| **Tools**, **Memory**, **On step**, **On approval**, **Compaction** | See How it behaves | |

- \`status\` is \`done\`, or \`awaiting_approval\` when a call is held. \`pending\` lists the held calls: \`{ approvalId, toolCallId, toolName, input }\`.
- \`steps\` lists every step: \`{ stepNumber, text, toolCalls, toolResults, toolErrors, finishReason, usage }\`, plus \`compactions\` when a compaction ran before it.
- \`usage\` adds up the tokens of all steps.
- With **Fallback models**, a step that fails moves to the next model with the conversation so far, and the rest of the run stays on the model that worked. \`model\` is the one that answered last.
- \`object\` is only there with object output.

## Example
A support bot that looks up orders and remembers the chat:

\`\`\`
Entrypoint → Agent (Prompt: js:input.body.message, SSE handle: js:input.sse)
               ├─ tools  → Tool (get_order) ── execute → DB Get Single (orders)
               ├─ memory → Memory (Thread id: js:getRequestBody().chatId)
               └─ success → Response 200 (js:input.text)
\`\`\`

## How it behaves
1. If **Memory** is wired, its chain runs with \`{ op: "load" }\` and returns the earlier messages.
2. Before every step, the **Compaction** strategies run, when wired. Past their threshold they shorten what the model is sent from then on.
3. The model gets the system prompt, the history, the messages and the prompt, and either answers or asks for tools.
4. Asked-for tools run (at the same time unless **Parallel tool calls** is off) and their results go back to the model, which takes the next step.
5. After each step the **On step** chain runs with that step, before the next one starts.
6. When the run ends, the **Memory** chain runs with \`{ op: "save", messages, run, persist }\`: the new messages and the model's reply, and a compaction's summary to keep as \`persist\`.

- A tool that fails never fails the agent: the model gets the error as the tool's result. It shows in the step's \`toolErrors\`.
- A Tool block that cannot be set up is skipped with a warning in the logs.
- Before the first step every tool name is checked: two tools with the same name, or a name a provider refuses (letters, digits, \`_\` and \`-\`, up to 64), fail the run. The message names both tools.
- With a **Lazy Tools** block wired, the model also gets \`search_tools\` and \`load_tools\`. Its tools are sent from the step after they are loaded, or right away when the model calls one by name. Tools loaded earlier in the conversation stay loaded.
- With an **SSE handle**, the client gets \`text-delta\`, \`tool-call\`, \`tool-result\`, \`tool-error\`, \`step\` and a last \`finish\` event. The stream stays open.
- The run stops when the caller disconnects or, while streaming, when the stream's client leaves.
- Compaction never changes what is saved to **Memory**: every message is saved. A strategy that fails, or returns messages that drop a system message or the latest user message or split a tool call from its result, leaves the conversation as it was. The step's \`compactions\` holds what happened, with the error.
- With object output, the last step's answer must match the schema. The run is not repeated when it does not, since tools may already have acted.
- The trace shows one \`invoke_agent\` step (\`invoke_agent <name>\` with an **Agent name**), with a \`chat <model>\` step per model call and an \`execute_tool <name>\` step per tool call inside it, and a \`compaction <strategy>\` step before each model call when **Compaction** is wired.
- With a **Traces destination**, the same steps are also sent there, apart from the project's own destination. An AI block in a tool's chain that has one too shows up inside this run's \`invoke_agent\` step.

## Tool approval
- A tool's **Approval** decides each call: run it, reject it (the model is told), or hold it.
- A held call ends the run with \`status: "awaiting_approval"\`. The call is saved to **Memory**, then **On approval** runs with \`{ pending }\`.
- A **Tool Approval** block answers it. Nothing starts the Agent again for you: chain an Agent after that block, or let the next chat message do it. That run on the thread runs the approved call, or tells the model it was rejected, then goes on. A prompt sent with it goes to the model after the call's result.
- While a call waits, a run on the thread returns \`awaiting_approval\` with \`pending\` and does not call the model or save anything. It runs **On approval** again, so a failed notice is retried.
- The check sees only what **Memory** loads: load enough for the held step, or the held call can fall outside the window.
- Only answers saved in **Memory** count: approval parts in **Messages** are dropped, so a caller cannot approve its own call.
- A tool with **Approval** and no **Memory** wired fails the run before the first step.
- The tool's \`execute_tool\` step records \`fluxify.tool.approval\` (\`approved\`, \`rejected\` or \`held\`) and \`fluxify.tool.approval.reason\`: the Tool Approval block's reason, or the rule.

## Related blocks
- **Tool**: one tool, made of your own blocks.
- **MCP Tools**: the tools of a remote MCP server.
- **Lazy Tools**: tools the model searches for and loads when it needs them.
- **Tool Approval**: answers a call the run held.
- **Memory**: keeps the conversation in your database.
- **Compactor** and **Custom Compaction**: keep a long conversation inside the context window.
- **LLM Call**: one model call, no tools.`,
	invoke: ["sync"],
	permissions: { integrations: ["ai", "observability"] },
	tabs: ["General", "Tools", "Settings", "Streaming"],
	params: {
		...modelParams,
		agentName: param.string({
			label: "Agent name",
			description:
				"Names this agent's trace step `invoke_agent <name>`, to tell agents apart. Empty: `invoke_agent`",
			tab: "Settings",
		}),
		maxSteps: param.number({
			label: "Max steps",
			default: 10,
			min: 1,
			max: 100,
			integer: true,
			tab: "Tools",
		}),
		stopOnTools: param.array({
			label: "Stop on tools",
			description: "End the run right after one of these tools was called",
			of: "tool name",
			tab: "Tools",
		}),
		toolChoice: param.select({
			label: "Tool choice",
			options: ["auto", "required", "none"],
			default: "auto",
			tab: "Tools",
		}),
		parallelToolCalls: param.boolean({ label: "Parallel tool calls", default: true, tab: "Tools" }),
		contextWindow: param.number({
			label: "Context window",
			description:
				"The model's context window, in tokens: what Compaction thresholds are a share of",
			default: 128_000,
			min: 1,
			integer: true,
			tab: "Settings",
		}),
		maxLoaded: param.number({
			label: "Max loaded tools",
			description: "With Lazy Tools: the most tools one run may load",
			default: 20,
			min: 1,
			max: 128,
			integer: true,
			tab: "Tools",
		}),
	},
	handles: {
		out: [handle.out("success"), handle.out("failure")],
		body: [
			handle.body("tools", "bottom-left", { allowMultiple: true }),
			handle.body("memory", "bottom-right"),
			handle.body("onStep", "top-right"),
			handle.body("onApproval", "right"),
			handle.body("compaction", "top-left", { allowMultiple: true }),
		],
	},
	async run({ params: p, ctx, executeHandle }) {
		const tracing = await tracingOf(ctx, p);
		// a branch hands one tool (Tool), a list (MCP Tools) or a lazy group; one that failed is `{ error }`
		const { tools: found, groups } = flattenTools(await executeHandle("tools"), (m) =>
			ctx.vars.logger.logWarn(m),
		);
		// the approval decision of each call this run, for its execute_tool span
		const decisions = new Map<string, Decision>();
		/** a held or rejected call never runs: its span says so */
		const decisionSpan = (name: string, toolCallId: string, input: unknown, approval: Decision) =>
			toolSpan(
				ctx,
				found.find((t) => t.name === name) ?? { name },
				{ toolCallId, input, approval },
				tracing,
				async () => undefined,
			);
		const tools: ToolSet = {};
		const toolApproval: Record<
			string,
			SingleToolApprovalFunction<unknown, unknown, Record<string, unknown>>
		> = {};
		for (const t of found) {
			tools[t.name] = tool({
				description: t.description,
				inputSchema: validatedSchema(t.inputSchema, `the input schema of tool '${t.name}'`),
				execute: (input, { toolCallId, abortSignal }) =>
					toolSpan(
						ctx,
						t,
						{ toolCallId, input, approval: decisions.get(toolCallId) },
						tracing,
						() => t.call(input, abortSignal),
					),
			});
			const approval = t.approval;
			if (!approval) continue;
			const reason = approval === "always" ? "approval: always" : "approval condition";
			toolApproval[t.name] = async (input, { toolCallId }) => {
				// the SDK asks again before running a call a person approved: their decision stands
				if (decisions.has(toolCallId)) return "user-approval";
				const d = await decide(approval, input, t.name);
				if (d === "approve") {
					decisions.set(toolCallId, { decision: "approved", reason });
					return { type: "approved", reason };
				}
				const decision: Decision = { decision: d === "hold" ? "held" : "rejected", reason };
				await decisionSpan(t.name, toolCallId, input, decision);
				return d === "hold" ? "user-approval" : { type: "denied", reason };
			};
		}
		// many strategies run as a pipeline, in handle order
		const strategies: Strategy[] = [];
		for (const s of await executeHandle("compaction")) {
			if (isStrategy(s)) strategies.push(s);
			else
				ctx.vars.logger.logWarn(`a compaction block failed and was skipped: ${JSON.stringify(s)}`);
		}
		const strategy = strategies.length > 1 ? pipeline(strategies) : strategies[0];
		const history = await executeHandle("memory", { op: "load" } satisfies MemoryRequest);
		if (history !== undefined && !Array.isArray(history))
			throw new Error('the memory chain must return a list of messages for { op: "load" }');
		const gated = found.find((t) => t.approval);
		if (gated && history === undefined)
			throw new Error(
				`${gated.source} has Approval set: a held call waits in the thread, so wire a Memory block to the Agent`,
			);
		// only responses loaded from Memory may answer an approval
		const input = stripApprovals(inputMessages(p));
		const approvals = history ? approvalState(history) : undefined;
		// a pending approval blocks the thread: no model call, nothing saved
		if (approvals?.pending.length) {
			// again on every blocked run: a reminder, and a retry when the first notice failed
			await executeHandle("onApproval", { pending: approvals.pending });
			return {
				output: {
					status: "awaiting_approval",
					pending: approvals.pending,
					text: "",
					steps: [],
					usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
					finishReason: "other",
					response: { messages: [] },
				},
				handle: "success",
			};
		}
		// resuming: the SDK runs approved calls before the first step; the new input goes after them
		const answered = approvals?.answered ?? [];
		for (const a of answered) {
			const approval: Decision = {
				decision: a.response.approved ? "approved" : "rejected",
				...(typeof a.response.reason === "string" && { reason: a.response.reason }),
			};
			if (approval.decision === "approved") decisions.set(a.toolCallId, approval);
			else await decisionSpan(a.toolName, a.toolCallId, a.input, approval);
		}
		const past = answered.length ? answersLast(history ?? [], answered) : (history ?? []);
		const resumeInput = answered.length && input.length ? input : undefined;
		const lazy = groups.length
			? lazySupport(ctx, tracing, tools, found, groups, [...past, ...input], p.maxLoaded)
			: undefined;
		// before each step: compaction, then the tools the step may call
		let state: unknown;
		let persist: ModelMessage[] | undefined;
		const compactions: CompactionEvent[] = [];
		const prepareStep: PrepareStepFunction<ToolSet> = async ({ steps, model, ...step }) => {
			// the SDK keeps sending a step's messages from then on
			const messages =
				resumeInput && !steps.length ? [...step.messages, ...resumeInput] : step.messages;
			let compacted = messages !== step.messages ? messages : undefined;
			if (strategy) {
				const input = {
					messages,
					usage: steps.at(-1)?.usage,
					contextWindow: p.contextWindow,
					state,
					model,
					signal: ctx.signal,
				};
				const r = await tracedCompaction(ctx, strategy, input, tracing);
				state = r.state;
				persist = r.persist ?? persist;
				if (r.event) compactions.push(r.event);
				if (r.messages !== messages) compacted = r.messages;
			}
			// add only, in load order: the tool list a provider caches only gets longer
			const active = lazy?.active();
			return {
				...(compacted && { messages: compacted }),
				...(active && { activeTools: active, toolOrder: active }),
			};
		};
		const steps: StepEvent[] = [];
		// a failing On step chain ends the run: the AI SDK would swallow its error
		const stop = new AbortController();
		let stepError: unknown;
		const agentName = p.agentName?.trim();
		const r = await ctx.span(
			agentName ? `invoke_agent ${agentName}` : "invoke_agent",
			async (span) => {
				const r = await callModel(ctx, p, tracing, {
					messages: resumeInput ? past : [...past, ...input],
					tools,
					toolChoice: p.toolChoice,
					stopWhen: [
						isStepCount(p.maxSteps),
						...(p.stopOnTools?.length ? [hasToolCall(...p.stopOnTools.map(String))] : []),
					],
					...(!p.parallelToolCalls && {
						toolCallConcurrency: 1,
						providerOptions: {
							openai: { parallelToolCalls: false },
							anthropic: { disableParallelToolUse: true },
						},
					}),
					signal: stop.signal,
					...((lazy || strategy || resumeInput) && { prepareStep }),
					...(lazy && { repairToolCall: lazy.repair }),
					...(Object.keys(toolApproval).length && { toolApproval }),
					onStepEnd: async (s) => {
						const event = stepEvent(s);
						if (compactions.length) event.compactions = compactions.splice(0);
						steps.push(event);
						try {
							if (p.sse) await ctx.sse.send(p.sse, event, { event: "step" });
							await executeHandle("onStep", event);
						} catch (error) {
							stepError ??= error;
							stop.abort(error);
						}
					},
				}).catch((error) => {
					throw stepError ?? error;
				});
				if (stepError) throw stepError;
				span.setAttributes({
					...runAttributes(r),
					"gen_ai.provider.name": r.model.provider,
					"gen_ai.request.model": r.model.modelId,
				});
				return r;
			},
			{
				attributes: {
					"gen_ai.operation.name": "invoke_agent",
					...(agentName && { "gen_ai.agent.name": agentName }),
				},
				tracer: tracing.tracer,
			},
		);

		const run = { steps, usage: r.usage, finishReason: r.finishReason };
		// saved in the order the model saw them: a resume's tool results come before the new input
		const lead = resumeInput ? r.messages.findIndex((m) => m.role !== "tool") : 0;
		const at = lead < 0 ? r.messages.length : lead;
		if (history !== undefined) {
			const save: MemoryRequest = {
				op: "save",
				messages: [...r.messages.slice(0, at), ...input, ...r.messages.slice(at)],
				run,
				...(persist && { persist }),
			};
			await executeHandle("memory", save);
		}
		const pending = approvalState(r.messages).pending;
		// after the save, so whoever it notifies can answer at once
		if (pending.length) await executeHandle("onApproval", { pending });
		return {
			output: {
				status: pending.length ? "awaiting_approval" : "done",
				...(pending.length && { pending }),
				text: r.text,
				...(p.outputMode === "object" && { object: r.object }),
				...run,
				model: r.model,
				response: { messages: r.messages },
			},
			handle: "success",
		};
	},
});
