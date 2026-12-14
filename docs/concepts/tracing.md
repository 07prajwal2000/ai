---
title: Tracing
description: The trace steps fluxify/ai blocks record for model calls, tool calls and agent runs, their OpenTelemetry GenAI attributes, the Record content in traces setting, and where to see or export them.
---

# Tracing

Every model call, tool call and agent run of these blocks shows as a step in the run's trace, with the model, the finish reason and the token counts. You can read them in Fluxify's execution recordings or send them to your own observability service.

The steps and their attributes follow the [OpenTelemetry GenAI conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/), so tools that understand AI traces (Langfuse, Grafana, Datadog, Honeycomb and others) show them as model and tool calls.

## The steps

| Step | Recorded by | When |
| :--- | :--- | :--- |
| `chat <model>` | LLM Call, Agent | Once per model call, like `chat gpt-4o-mini`. An agent makes one per step |
| `execute_tool <name>` | Agent | Once per tool call, like `execute_tool get_order` |
| `auto_load_tool <name>` | Agent | A lazy tool the model called before loading it, loaded on the spot |
| `compaction <strategy>` | Agent, Compactor | Before each model call when the Agent's **Compaction** handle is wired, and each time a Compactor runs on its own |
| `invoke_agent`, or `invoke_agent <name>` | Agent | Once per run, around all of its model and tool calls. The name is the Agent's **Agent name**, when set |

An agent run that called one tool looks like this:

```
Agent
└─ invoke_agent
   ├─ chat gpt-4o-mini           (step 0: asks for get_order)
   ├─ execute_tool get_order
   └─ chat gpt-4o-mini           (step 1: answers)
```

With `support-bot` as the Agent's **Agent name**, the outer step is `invoke_agent support-bot`. Renaming the block on the canvas does not change it.

A failed model or tool call is marked as failed, with its error.

## Attributes

### `chat <model>`

| Attribute | What it holds |
| :--- | :--- |
| `gen_ai.operation.name` | `chat` |
| `gen_ai.provider.name` | The provider, as the AI integration names it |
| `gen_ai.request.model` | The model asked for |
| `gen_ai.request.temperature`, `gen_ai.request.max_tokens`, `gen_ai.request.top_p`, `gen_ai.request.seed`, `gen_ai.request.stop_sequences` | The settings you set, when you set them |
| `gen_ai.output.type` | `text`, or `json` for object output |
| `gen_ai.response.id` | The provider's id for the answer |
| `gen_ai.response.model` | The model that answered |
| `gen_ai.response.finish_reasons` | Why it stopped, like `stop` or `tool-calls` |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` | Token counts |
| `fluxify.ai.fallback.index`, `fluxify.ai.fallback.error` | Only on a [fallback model](/blocks/llm-call#fallback-models): its position in the list (`1` is the first fallback), and the error of the model before it that caused the switch |
| `gen_ai.input.messages`, `gen_ai.output.messages` | Only with **Record content in traces**: the messages sent and the answer |

### `execute_tool <name>`

| Attribute | What it holds |
| :--- | :--- |
| `gen_ai.operation.name` | `execute_tool` |
| `gen_ai.tool.name` | The tool's name |
| `gen_ai.tool.type` | `function` |
| `gen_ai.tool.description` | The tool's description, when it has one |
| `gen_ai.tool.call.id` | The id of the call, the same as `toolCallId` in the Agent's `steps` |
| `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result` | Only with **Record content in traces**: the arguments and the result |
| `fluxify.tools.found` | `search_tools` only: how many tools matched |
| `fluxify.tools.loaded`, `fluxify.tools.unknown` | `load_tools` only: the names loaded, and the names that are no tool |
| `fluxify.tool.approval` | A tool with **Approval** only: `approved`, `rejected` or `held`. A held or rejected call gets this step too, though it never ran |
| `fluxify.tool.approval.reason` | Who decided: the [Tool Approval](/blocks/tool-approval) block's reason, or the rule (`approval: always`, `approval condition`) |

### `auto_load_tool <name>`

| Attribute | What it holds |
| :--- | :--- |
| `gen_ai.tool.name` | The lazy tool loaded |
| `fluxify.tools.auto_loaded` | `true` |

It fails when the run already loaded **Max loaded tools**; the model then gets that error as the tool's result. See [Lazy Tools](/blocks/lazy-tools).

### `compaction <strategy>`

| Attribute | What it holds |
| :--- | :--- |
| `fluxify.compaction.strategy` | The strategy's name, like `slidingWindow`, `summarize` or `pipeline` |
| `fluxify.compaction.compacted` | Whether it changed the messages |
| `fluxify.compaction.tokens_before`, `fluxify.compaction.tokens_after` | Estimated tokens before and after, when it acted |
| `fluxify.compaction.error` | Why the strategy's result was refused, when it was |

A summary's model call shows inside it as a `chat <model>` step.

### `invoke_agent`

| Attribute | What it holds |
| :--- | :--- |
| `gen_ai.operation.name` | `invoke_agent` |
| `gen_ai.agent.name` | The Agent's **Agent name**. Not there when it is empty |
| `gen_ai.provider.name`, `gen_ai.request.model` | The provider and model of the run |
| `gen_ai.response.finish_reasons` | How the run ended |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` | The tokens of all its steps together |

## Record content in traces

By default the trace holds only names, models, settings and token counts. Prompts, answers, tool arguments and tool results often hold personal or secret data, so they are left out.

Turn on **Record content in traces** (Settings tab of LLM Call and Agent, and on a summarizing Compactor) to add them. It is a per-block switch: turn it on where you are debugging, and leave it off where the data is sensitive.

::: warning
Execution recordings still show each block's input and output, whatever this switch says. The switch only covers the trace steps described on this page.
:::

## Where to see them

- **In an AI observability tool.** Pick a **Traces destination** on an [LLM Call](/blocks/llm-call#send-traces-to-a-destination), [Agent](/blocks/agent#send-traces-to-a-destination) or [Compactor](/blocks/compactor#send-traces-to-a-destination) to send that block's steps there, on top of the places below.
- **In Fluxify.** With [execution recording](https://docs.fluxify.rest/concepts/execution-recording) on, open a run under **Track Execution** and click the LLM Call or Agent block. Its steps are listed with their timing, and each step's attributes show under **Attributes**.
- **In your own tool.** Pick a traces destination (an OpenTelemetry integration) under **Project settings → Telemetry**, and turn tracing on for the route. The steps are exported with the route's trace. See [Telemetry Configuration](https://docs.fluxify.rest/concepts/telemetry-configuration).
