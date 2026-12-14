import { expect, it } from "bun:test";
import { type FakeTelemetry, fakeTelemetry, runBlock } from "@fluxify/sdk/testing";
import type { AgentTool } from "../../lib/tools";
import { aiIntegration, answer, callTools, scriptedModel } from "../../test-helpers";
import compactor from "../compaction/compactor";
import llmCall from "../llm/call";
import agent from "./agent";

const CONTENT = [
	"gen_ai.input.messages",
	"gen_ai.output.messages",
	"gen_ai.tool.call.arguments",
	"gen_ai.tool.call.result",
];

const integrations = (dest: FakeTelemetry, ...turns: Parameters<typeof scriptedModel>) => ({
	ai1: aiIntegration(scriptedModel(...turns)).fake,
	obs: { kind: "observability", client: dest },
});

const tool = (call: AgentTool["call"]) => ({
	label: "look",
	run: (): AgentTool => ({ name: "look", inputSchema: { type: "object" }, call }),
});

/** an agent that calls `look` once, then answers */
const runAgent = (
	dest: FakeTelemetry,
	params: { traces?: "obs"; recordContent?: boolean; agentName?: string },
	call: AgentTool["call"] = async () => "ok",
) =>
	runBlock(agent, {
		params: { llm: "ai1", prompt: "x", ...(params as object) },
		handles: { tools: [tool(call)] },
		ctx: { integrations: integrations(dest, callTools(["look", {}]), answer("done")) },
	});

const shape = (spans: { name: string; parent?: string }[]) =>
	spans.map((s) => [s.name, s.parent]);

it("sends an agent's spans, with GenAI attributes, to the Traces destination", async () => {
	const dest = fakeTelemetry();
	const r = await runAgent(dest, { traces: "obs" });
	expect(r.error).toBeUndefined();
	expect(shape(dest.spans)).toEqual([
		["invoke_agent", undefined],
		["chat mock-1", "invoke_agent"],
		["execute_tool look", "invoke_agent"],
		["chat mock-1", "invoke_agent"],
	]);
	expect(dest.spans.every((s) => s.ended)).toBe(true);
	expect(dest.spans[1]!.attributes).toMatchObject({
		"gen_ai.operation.name": "chat",
		"gen_ai.request.model": "mock-1",
		"gen_ai.usage.input_tokens": 5,
	});
	// the run's trace keeps its copy
	expect(r.spans).toHaveLength(4);
});

it("exports nothing and records the same run trace with no destination", async () => {
	const dest = fakeTelemetry();
	const without = await runAgent(dest, {});
	expect(dest.spans).toEqual([]);
	expect(without.telemetry.spans).toEqual([]);
	const with_ = await runAgent(fakeTelemetry(), { traces: "obs" });
	const trace = (r: typeof without) => r.spans.map((s) => [s.name, s.attributes]);
	expect(trace(without)).toEqual(trace(with_));
});

it("names the invoke_agent step after the Agent name, in the run trace and the export", async () => {
	// blank is the same as empty
	for (const [agentName, step, attr] of [
		["support-bot", "invoke_agent support-bot", "support-bot"],
		["  ", "invoke_agent", undefined],
		[undefined, "invoke_agent", undefined],
	]) {
		const dest = fakeTelemetry();
		const r = await runAgent(dest, { traces: "obs", agentName });
		for (const spans of [dest.spans, r.spans]) {
			const run = spans.find((x) => x.attributes?.["gen_ai.operation.name"] === "invoke_agent");
			expect(run?.name).toBe(step!);
			expect(run?.attributes?.["gen_ai.agent.name"]).toBe(attr);
		}
		// its model and tool calls stay inside it
		expect(dest.spans.filter((x) => x.parent === step)).toHaveLength(3);
	}
});

it("nests an agent run through a handle under the outer invoke_agent", async () => {
	const dest = fakeTelemetry();
	await runAgent(dest, { traces: "obs" }, async () => {
		const inner = await runBlock(llmCall, {
			params: { llm: "ai1", prompt: "y" },
			ctx: { integrations: integrations(dest, answer("not exported")) },
		});
		const nested = await runBlock(agent, {
			params: { llm: "ai1", prompt: "y", traces: "obs" as never },
			ctx: { integrations: integrations(dest, answer("inner")) },
		});
		return [inner.output, nested.output];
	});
	expect(shape(dest.spans)).toEqual([
		["invoke_agent", undefined],
		["chat mock-1", "invoke_agent"],
		["execute_tool look", "invoke_agent"],
		["invoke_agent", "execute_tool look"],
		["chat mock-1", "invoke_agent"],
		["chat mock-1", "invoke_agent"],
	]);
});

it("keeps content out of the run trace and the export unless Record content is on", async () => {
	for (const recordContent of [false, true]) {
		const dest = fakeTelemetry();
		const r = await runAgent(dest, { traces: "obs", recordContent });
		for (const spans of [dest.spans, r.spans]) {
			const keys = spans.flatMap((s) => Object.keys(s.attributes ?? {}));
			expect(CONTENT.filter((k) => keys.includes(k))).toEqual(recordContent ? CONTENT : []);
		}
	}
});

it("sends a Compactor's compaction and summary call to its destination", async () => {
	for (const recordContent of [false, true]) {
		const dest = fakeTelemetry();
		const r = await runBlock(compactor, {
			params: {
				operation: "run",
				strategy: "summarize",
				llm: "ai1" as never,
				traces: "obs" as never,
				recordContent,
				threshold: 0,
				keepSteps: 0,
				messages: [
					{ role: "user", content: "a" },
					{ role: "assistant", content: "b" },
					{ role: "user", content: "c" },
				],
			},
			ctx: { integrations: integrations(dest, answer("summary")) },
		});
		expect(r.error).toBeUndefined();
		expect(shape(dest.spans)).toEqual([
			["compaction summarize", undefined],
			["chat mock-1", "compaction summarize"],
		]);
		expect("gen_ai.input.messages" in dest.spans[1]!.attributes).toBe(recordContent);
	}
});
