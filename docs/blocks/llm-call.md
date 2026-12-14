---
title: LLM Call
description: The LLM Call block asks a model once and returns text, or a JSON object checked against a JSON Schema, with optional streaming to the client.
---

# LLM Call

Sends a prompt to the model of an AI integration and returns its answer, as text or as a JSON object that matches a schema.

## When to use it

- One question to a model with no tools: summarize, classify, translate, extract fields.
- Get structured data back: pick **object** output and describe the shape with a JSON Schema.
- Need the model to call tools or work in several steps? Use [Agent](/blocks/agent) instead.

## Inputs

| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| AI integration | Yes | | The AI provider connection to use |
| Model | No | The integration's model | A model id, like `gpt-4o-mini` |
| System prompt | No | | Instructions for the model |
| Prompt | One of the two | | The question, sent as the last user message |
| Messages | One of the two | | Code that returns earlier messages, in AI SDK format, to send before the prompt |
| Output | No | `text` | `text`, or `object` for JSON that matches **Object schema** |
| Object schema | With object output | An empty object | A JSON Schema |
| SSE handle (Streaming tab) | No | | A route's stream handle: the answer is sent to it as it is written |
| Temperature (Settings tab) | No | The provider's | From `0` to `2` |
| Max output tokens (Settings tab) | No | The provider's | The longest answer, in tokens |
| Top P (Settings tab) | No | The provider's | From `0` to `1` |
| Stop sequences (Settings tab) | No | | The model stops when it writes one of them |
| Seed (Settings tab) | No | | For more repeatable answers, where the provider supports it |
| Fallback models (Settings tab) | No | | Models to try, in order, when the model fails. Each is a model id of the same AI integration, or `{ "llm": integration id, "model": model id }`. See [Fallback models](#fallback-models) |
| Retries (Settings tab) | No | `2` | Tries again after a failed request or an object that does not match the schema. Up to `10` |
| Record content in traces (Settings tab) | No | Off | Adds the prompt and the answer to the trace |
| Traces destination (Settings tab) | No | | An observability integration that also gets this block's trace steps. See [Send traces to a destination](#send-traces-to-a-destination) |

## Outputs

| Handle | When | Output |
| :--- | :--- | :--- |
| `success` | The model answered | `{ text, object, finishReason, model, usage, response: { messages } }` |
| `failure` | The request failed, or every try gave an object that did not match | The error message |

- `object` is only there with object output.
- `usage` holds the token counts: `inputTokens`, `outputTokens`, `totalTokens`.
- `response.messages` is the model's reply as messages, ready to append to a conversation or save with [Memory](/blocks/memory).

## Example

Pull an invoice's total out of text:

```
Entrypoint → LLM Call (Output: object, Prompt: js:getRequestBody().text,
                       Object schema: { "type": "object", "properties": { "total": { "type": "number" } }, "required": ["total"] })
               └─ success → Response 200 (js:input.object)
```

For `"Invoice 42: two chairs, 120.50 EUR in total"`, the output is:

```json
{
  "text": "{\"total\":120.5}",
  "object": { "total": 120.5 },
  "finishReason": "stop",
  "usage": { "inputTokens": 61, "outputTokens": 9, "totalTokens": 70 },
  "response": { "messages": [{ "role": "assistant", "content": [{ "type": "text", "text": "{\"total\":120.5}" }] }] }
}
```

## How it behaves

- With both **Messages** and **Prompt**, the prompt is sent after the messages. With neither, the block fails.
- With an **SSE handle**, every piece of text is sent as a `text-delta` event, and a `finish` event closes the answer. The stream stays open, so later blocks can keep using it. A retried object answer is streamed again.
- The run stops when the caller disconnects or, while streaming, when the stream's client leaves.
- Every model call shows in the trace as a `chat <model>` step with the model, finish reason and token counts. See [Tracing](/concepts/tracing).

## Fallback models
- The call moves to the next model on a provider error, a `429` (rate limit), a `5xx` or a timeout. It never does on an abort (the caller left) or on any other `4xx`, since another model would get the same bad request.
- When every model fails, the failure is the last model's error.
- `model` says which model answered: `{ provider, modelId, index }`. `index` is `0` for the main model, `1` for the first fallback.
- The failed call shows in the trace as its own `chat <model>` step. The step of the model that answered records `fluxify.ai.fallback.index` and `fluxify.ai.fallback.error`, the error that caused the switch.
- With an **SSE handle**, a stream that cannot open moves to the next model. A stream that breaks after it opened does not.
- **Retries** only repeat after every model failed.

## Send traces to a destination

Pick a **Traces destination** to also send this block's trace steps to an observability tool made for AI, such as Langfuse, apart from where the rest of your project's traces go. The list shows the project's observability integrations that can take traces. You do not need tracing turned on for the route.

Each model call arrives as a `chat <model>` step with the model, token counts and timing, one more for every fallback tried. The run's trace keeps its own copy. Left empty, nothing changes.

Prompts and answers are left out, both here and in the run's trace, unless **Record content in traces** is on. Turn it on only when the destination may hold that data: it can include personal data.

## Related blocks

- [Agent](/blocks/agent): a model that calls tools in a loop.
- [Memory](/blocks/memory): load a conversation before the call and save the reply after it.
