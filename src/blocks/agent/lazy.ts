import type { BlockContext } from "@fluxify/sdk/blocks";
import {
	type ModelMessage,
	NoSuchToolError,
	type ToolCallRepairFunction,
	type ToolSet,
	tool,
} from "ai";
import { validatedSchema } from "../../lib/schema";
import { type Tracing, toolSpan } from "../../lib/telemetry";
import { type FlatTool, type Group, LOAD_TOOLS, lazyTools, SEARCH_TOOLS } from "../../lib/tools";

const SEARCH_DESCRIPTION =
	"Finds more tools you can load with load_tools: a keyword search over tool names, descriptions and group prefixes. Lists the groups and how many tools each has. An empty query lists every tool.";
const LOAD_DESCRIPTION =
	"Makes tools callable from your next step. Pass names from search_tools. Returns { loaded, unknown }.";

/**
 * What the Agent adds when a Lazy Tools block is wired (mirrors Fluxify's
 * agent): `search_tools` and `load_tools` in `all`, the tools the next step may
 * call (eager ones always, lazy ones once loaded), and a repair that loads a
 * lazy tool the model calls before loading it (#699).
 */
export function lazySupport(
	ctx: BlockContext,
	tracing: Tracing,
	all: ToolSet,
	found: FlatTool[],
	groups: Group[],
	history: ModelMessage[],
	maxLoaded: number,
) {
	const lazy = lazyTools(found, groups, history, maxLoaded);
	const eager = [
		...found.filter((t) => t.group === undefined).map((t) => t.name),
		SEARCH_TOOLS,
		LOAD_TOOLS,
	];
	all[SEARCH_TOOLS] = tool({
		description: SEARCH_DESCRIPTION,
		inputSchema: validatedSchema(
			{
				type: "object",
				properties: {
					query: { type: "string", description: "Words to look for" },
					prefix: { type: "string", description: "Only the group with this prefix" },
				},
				required: ["query"],
			},
			SEARCH_TOOLS,
		),
		execute: (input, { toolCallId }) =>
			toolSpan(
				ctx,
				{ name: SEARCH_TOOLS, description: SEARCH_DESCRIPTION },
				{ toolCallId, input },
				tracing,
				async () => {
					const { query, prefix } = input as { query: string; prefix?: string };
					return lazy.search(query, prefix);
				},
				(r) => ({ "fluxify.tools.found": r.tools.length + (r.more ?? 0) }),
			),
	});
	all[LOAD_TOOLS] = tool({
		description: LOAD_DESCRIPTION,
		inputSchema: validatedSchema(
			{
				type: "object",
				properties: { names: { type: "array", items: { type: "string" }, minItems: 1 } },
				required: ["names"],
			},
			LOAD_TOOLS,
		),
		execute: (input, { toolCallId }) =>
			toolSpan(
				ctx,
				{ name: LOAD_TOOLS, description: LOAD_DESCRIPTION },
				{ toolCallId, input },
				tracing,
				async () => {
					const r = { loaded: [] as string[], unknown: [] as string[], notLoaded: [] as string[] };
					for (const name of (input as { names: string[] }).names) {
						const state = lazy.load(name);
						(state === "loaded" ? r.loaded : state === "unknown" ? r.unknown : r.notLoaded).push(
							name,
						);
					}
					return {
						loaded: r.loaded,
						unknown: r.unknown,
						...(r.notLoaded.length && {
							notLoaded: r.notLoaded,
							reason: `one run loads at most ${maxLoaded} tools`,
						}),
					};
				},
				(r) => ({ "fluxify.tools.loaded": r.loaded, "fluxify.tools.unknown": r.unknown }),
			),
	});
	const repair: ToolCallRepairFunction<ToolSet> = async ({ toolCall, tools: step, error }) => {
		const name = toolCall.toolName;
		if (!NoSuchToolError.isInstance(error) || !lazy.has(name)) return null;
		await ctx.span(
			`auto_load_tool ${name}`,
			async () => {
				if (lazy.load(name) === "full")
					throw new Error(
						`tool '${name}' is not loaded, and this run already loaded ${maxLoaded} tools`,
					);
			},
			{
				attributes: { "gen_ai.tool.name": name, "fluxify.tools.auto_loaded": true },
				tracer: tracing.tracer,
			},
		);
		// `step` is what the SDK parses and runs this step against: the call runs now
		(step as ToolSet)[name] = all[name] as ToolSet[string];
		return toolCall;
	};
	return { active: () => [...eager, ...lazy.loaded], repair };
}
