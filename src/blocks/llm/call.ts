import { block, handle } from "@fluxify/sdk/blocks";
import { NoObjectGeneratedError } from "ai";
import { callModel, inputMessages, modelParams } from "../../lib/model";
import { tracingOf } from "../../lib/telemetry";

export default block({
	name: "fluxify/ai/llm/call",
	label: "LLM Call",
	description: "Asks a model once, for text or a JSON object.",
	icon: "./icons/llm-call.svg",
	shape: "wide",
	docs: `Sends a prompt to the model of an AI integration and returns its answer, as text or as a JSON object that matches a schema.

## When to use it
- One question to a model with no tools: summarize, classify, translate, extract fields.
- Get structured data back: pick **object** output and describe the shape with a JSON Schema.
- Need the model to call tools or work in several steps? Use **Agent** instead.

## Inputs
| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| AI integration | Yes | | The AI provider connection to use |
| Model | No | The integration's model | A model id, like \`gpt-4o-mini\` |
| System prompt | No | | Instructions for the model |
| Prompt | One of the two | | The question, sent as the last user message |
| Messages | One of the two | | Code that returns earlier messages, in AI SDK format, to send before the prompt |
| Output | No | \`text\` | \`text\`, or \`object\` for JSON that matches **Object schema** |
| Object schema | With object output | An empty object | A JSON Schema |
| SSE handle (Streaming tab) | No | | A route's stream connection id: the answer is sent to it as it is written |
| Temperature, Max output tokens, Top P, Stop sequences, Seed (Settings tab) | No | The provider's | Passed to the model |
| Fallback models (Settings tab) | No | | Models to try, in order, when the model fails with a provider error, 429, 5xx or timeout. Each is a model id of the same integration, or \`{ "llm": integration id, "model": model id }\` |
| Retries (Settings tab) | No | \`2\` | Tries again after a failed request or an object that does not match the schema |
| Record content in traces (Settings tab) | No | Off | Adds the prompt and the answer to the trace |
| Traces destination (Settings tab) | No | | An observability integration that also gets this block's trace steps |

## Outputs
| Handle | When | Output |
| :--- | :--- | :--- |
| \`success\` | The model answered | \`{ text, object, finishReason, model, usage, response: { messages } }\` |
| \`failure\` | The request failed, or every try gave an object that did not match | The error message |

- \`object\` is only there with object output.
- \`model\` is the model that answered: \`{ provider, modelId, index }\`, with \`index\` \`0\` for the main model and \`1\` for the first fallback.
- \`usage\` holds the token counts: \`inputTokens\`, \`outputTokens\`, \`totalTokens\`.
- \`response.messages\` is the model's reply as messages, ready to append to a conversation or save with **Memory**.

## Example
Pull an invoice's fields out of text:

\`\`\`
Entrypoint → LLM Call (Output: object, Prompt: js:input.text,
                       Object schema: { "type": "object", "properties": { "total": { "type": "number" } }, "required": ["total"] })
               └─ success → Response 200 (js:input.object)
\`\`\`

## How it behaves
- With both **Messages** and **Prompt**, the prompt is sent after the messages.
- With an **SSE handle**, every piece of text is sent as a \`text-delta\` event, and a \`finish\` event closes the answer. The stream stays open, so later blocks can keep using it. A retried object answer is streamed again.
- The run stops when the caller disconnects or, while streaming, when the stream's client leaves.
- Every model call shows in the trace as a \`chat <model>\` step with the model, finish reason and token counts. A fallback's step also records \`fluxify.ai.fallback.index\` and \`fluxify.ai.fallback.error\`, the error that caused the switch.
- With a **Traces destination**, the same steps are also sent there, apart from the project's own destination. Prompts and answers are only in them with **Record content in traces**.
- Fallback models are never tried after an abort or a 4xx other than 429. When every model fails, the last error is the failure.

## Related blocks
- **Agent**: a model that calls tools in a loop.
- **Memory**: load a conversation before the call and save the reply after it.`,
	invoke: ["sync"],
	permissions: { integrations: ["ai", "observability"] },
	tabs: ["General", "Settings", "Streaming"],
	params: modelParams,
	handles: { out: [handle.out("success"), handle.out("failure")] },
	async run({ params, ctx }) {
		const messages = inputMessages(params);
		const tracing = await tracingOf(ctx, params);
		for (let attempt = 0; ; attempt++) {
			try {
				const r = await callModel(ctx, params, tracing, { messages });
				return {
					output: {
						text: r.text,
						...(params.outputMode === "object" && { object: r.object }),
						finishReason: r.finishReason,
						model: r.model,
						usage: r.usage,
						response: { messages: r.messages },
					},
					handle: "success",
				};
			} catch (error) {
				if (!NoObjectGeneratedError.isInstance(error) || attempt >= params.retries) throw error;
			}
		}
	},
});
