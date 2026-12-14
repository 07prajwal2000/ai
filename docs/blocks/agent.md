---
title: Agent
description: The Agent block runs a model in a loop that calls the tools wired to it, with memory, a per-step handle, stop conditions and streaming of every step.
---

# Agent

Runs a model in a loop: the model may call the tools wired to **Tools**, sees their results, and goes on until it answers, a stop condition is met, or it runs out of steps.

## When to use it

- A task that needs data or actions the model does not have: look up an order, search docs, create a ticket.
- A chat assistant that remembers the conversation: wire a [Memory](/blocks/memory) block to **Memory**.
- A long conversation or many tool steps: wire a [Compactor](/blocks/compactor) to **Compaction** to stay inside the context window.
- One model call with no tools is simpler with [LLM Call](/blocks/llm-call).

## Inputs

Everything [LLM Call](/blocks/llm-call#inputs) takes (AI integration, Model, System prompt, Prompt, Messages, Output, Object schema, SSE handle and the Settings tab), plus:

| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Max steps (Tools tab) | No | `10` | The most model calls in one run, from `1` to `100`. Each step is one call, plus the tools it asked for |
| Stop on tools (Tools tab) | No | | Tool names: the run ends right after one of them was called |
| Tool choice (Tools tab) | No | `auto` | `auto` lets the model choose, `required` makes it call a tool every step, `none` turns tools off |
| Parallel tool calls (Tools tab) | No | On | Off: the model is asked for one tool call at a time, and calls run one after another |
| Max loaded tools (Tools tab) | No | `20` | With [Lazy Tools](/blocks/lazy-tools): the most tools one run may load, from `1` to `128` |
| **Tools** handle (bottom left) | No | | [Tool](/blocks/tool), [MCP Tools](/blocks/mcp-tools) and [Lazy Tools](/blocks/lazy-tools) blocks, as many as you like |
| **Memory** handle (bottom right) | No | | A [Memory](/blocks/memory) block, or any chain that loads and saves messages |
| **On step** handle (top right) | No | | A chain that runs after every step with the step's details |
| **On approval** handle (right) | No | | A chain that runs when the run holds tool calls for approval, with `{ pending }`. See [Tool approval](#tool-approval) |
| Agent name (Settings tab) | No | | Names the run's trace step `invoke_agent <name>`, like `invoke_agent support-bot`, so a tracing tool can tell your agents apart and filter on them. See [Tracing](/concepts/tracing#invoke-agent) |
| Context window (Settings tab) | No | `128000` | The model's context window in tokens. [Compaction](/concepts/compaction) thresholds are a share of it |
| **Compaction** handle (top left) | No | | [Compactor](/blocks/compactor) and [Custom Compaction](/blocks/custom-compaction) blocks. Several run one after another, in handle order |

On the Settings tab, **Fallback models** names models to try, in order, when the model fails (see [Fallback models](#fallback-models)), and **Retries** only repeats a failed request. A whole run is never repeated, because tools may already have acted.

## Outputs

| Handle | When | Output |
| :--- | :--- | :--- |
| `success` | The run finished | `{ status, text, object, steps, usage, finishReason, model, response: { messages } }` |
| `success` | A tool call waits for approval | The same, with `status: "awaiting_approval"` and `pending` |
| `failure` | The model, the memory chain or the On step or On approval chain failed, or the run was stopped | The error message |
| **Tools**, **Memory**, **On step**, **On approval**, **Compaction** | See [How it behaves](/blocks/agent#how-it-behaves) | |

- `status` is `done`, or `awaiting_approval` when a tool call is held. `pending` then lists the held calls: `{ approvalId, toolCallId, toolName, input }`.
- `steps` lists every step: `{ stepNumber, text, toolCalls, toolResults, toolErrors, finishReason, usage }`, plus `compactions` when a compaction ran before it. See [Events and Transparency](/concepts/events#the-step).
- `usage` adds up the tokens of all steps.
- `object` is only there with object output.
- `response.messages` is everything the model said in this run, tool calls and results included.

## Example

A support bot that looks up orders and remembers the chat:

```
Entrypoint → Agent (Prompt: js:getRequestBody().message)
               ├─ tools  → Tool (get_order) ── execute → DB Get Single (orders)
               ├─ memory → Memory (Thread id: js:getRequestBody().chatId)
               └─ success → Response 200 (js:input.text)
```

One step of `steps`, where the model called a tool:

```json
{
  "stepNumber": 0,
  "text": "",
  "toolCalls": [{ "toolCallId": "call_1", "toolName": "get_order", "input": { "id": "A-17" } }],
  "toolResults": [{ "toolCallId": "call_1", "toolName": "get_order", "output": { "id": "A-17", "status": "shipped" } }],
  "toolErrors": [],
  "finishReason": "tool-calls",
  "usage": { "inputTokens": 112, "outputTokens": 18, "totalTokens": 130 }
}
```

## How it behaves

1. If **Memory** is wired, its chain runs with `{ op: "load" }` and returns the earlier messages.
2. Before every step, the **Compaction** strategies run, when wired. Past their threshold they shorten what the model is sent from then on. See [Compaction](/concepts/compaction).
3. The model gets the system prompt, the history, the messages and the prompt, and either answers or asks for tools.
4. Asked-for tools run (at the same time unless **Parallel tool calls** is off) and their results go back to the model, which takes the next step.
5. After each step the **On step** chain runs with that step, before the next one starts.
6. When the run ends, the **Memory** chain runs with `{ op: "save", messages, run, persist }`: the new messages and the model's reply, the run's steps, usage and finish reason, and a compaction's summary to keep as `persist`.

- A tool that fails never fails the agent: the model gets the error as the tool's result. It shows in the step's `toolErrors`.
- A Tool block that cannot be set up is skipped with a warning in the logs.
- Before the first step every tool name is checked: two tools with the same name, or a name a provider refuses (letters, digits, `_` and `-`, up to 64), fail the run. The message names both tools, like `two tools are named 'crm_find': tool 'crm_find' on the Tools handle and tool 'find' in Lazy Tools 'crm'`.
- With a [Lazy Tools](/blocks/lazy-tools) block wired, the model also gets `search_tools` and `load_tools`. Its tools are sent from the step after they are loaded, or right away when the model calls one by name. Tools loaded earlier in the conversation stay loaded.
- A failing **On step** chain stops the run, which then fails with that chain's error.
- With an **SSE handle**, the client gets `text-delta`, `tool-call`, `tool-result`, `tool-error`, `step` and a last `finish` event. The stream stays open. See [Events and Transparency](/concepts/events).
- The run stops when the caller disconnects or, while streaming, when the stream's client leaves.
- Compaction never changes what is saved to **Memory**: every message is saved, and [Memory](/blocks/memory) stores the summary flagged so the next load starts from it. A strategy that fails, or returns messages that drop a system message or the latest user message or split a tool call from its result, leaves the conversation as it was. The step's `compactions` holds what happened, with the error.
- With object output, the last step's answer must match the schema. The run is not repeated when it does not, since tools may already have acted.
- The trace shows one `invoke_agent` step (`invoke_agent <name>` with an **Agent name**), with a `chat <model>` step per model call and an `execute_tool <name>` step per tool call inside it, and a `compaction <strategy>` step before each model call when **Compaction** is wired. See [Tracing](/concepts/tracing).

## Tool approval

A [Tool](/blocks/tool#approval) or [MCP Tools](/blocks/mcp-tools#approval) block's **Approval** decides each call: run it, reject it, or hold it for a person. The [Tool Approval walkthrough](/concepts/tool-approval) shows the whole setup, with the routes.

1. A rejected call does not run: the model gets it back as denied, with the reason, and goes on.
2. A held call ends the run with `status: "awaiting_approval"` and `pending`. The other calls of that step still run. The held call is saved to **Memory** with the rest, then **On approval** runs with `{ pending }`: post it to Slack, send an email.
3. A [Tool Approval](/blocks/tool-approval) block, usually on another route, saves the decision to the thread.
4. The next run on the thread resumes. Nothing starts it for you: chain an Agent after the Tool Approval block, or let the next chat message do it. It runs the approved call, or tells the model it was rejected, and the model goes on. A prompt sent with that run goes to the model after the call's result, and is saved in that order.

- While a call waits, every run on the thread returns `awaiting_approval` with `pending`, zero `usage` and `finishReason: "other"`. It does not call the model or save anything, so new chat messages cannot get past a pending approval. It runs **On approval** again: a reminder, and a retry when the first notice failed.
- The check sees only what **Memory** loads. Load enough for the held step (its tool call and the results next to it): with a very small **Last messages** or **Token budget** the held call can fall outside the window, and the run goes ahead without it.
- Only decisions loaded from **Memory** count. Approval parts in **Messages** are dropped, so a caller cannot approve its own call.
- A call a person approved runs even if the tool's condition would decide otherwise now.
- A tool with **Approval** and no **Memory** wired fails the run before the first step.
- A failing **On approval** chain fails the run; the held call is already saved, and the next run on the thread notifies again.
- The tool's `execute_tool` step records `fluxify.tool.approval` and `fluxify.tool.approval.reason`. A held or rejected call gets one too, though it never ran. See [Tracing](/concepts/tracing#execute-tool-name).

## Fallback models
The same setting as on [LLM Call](/blocks/llm-call#fallback-models), with the same rules for what fails over.
- It works per step. A step that fails moves to the next model with the conversation so far, and the rest of the run stays on the model that worked. Steps already done are not repeated, and tools do not run twice.
- `model` is the model that answered the last step: `{ provider, modelId, index }`.
- Each `chat <model>` step records the model it called. A step that moved over records `fluxify.ai.fallback.index` and `fluxify.ai.fallback.error`.
- Another run starts again from the main model.

## Send traces to a destination

Pick a **Traces destination** to also send this block's trace steps to an observability tool made for AI, such as Langfuse, apart from where the rest of your project's traces go. The list shows the project's observability integrations that can take traces. You do not need tracing turned on for the route.

The whole run arrives as one `invoke_agent` step (with its **Agent name**, when set) with its model calls, tool calls and compactions inside. The run's trace keeps its own copy. Left empty, nothing changes.

An AI block inside a tool's chain, such as a second Agent, shows up under the outer `invoke_agent` when it has a **Traces destination** too. Its steps are not sent when its own setting is empty. Other blocks in the chain (HTTP, database and so on) are not sent: they stay in the run's trace and the project's destination.

Prompts and answers are left out, both here and in the run's trace, unless **Record content in traces** is on. Turn it on only when the destination may hold that data: it can include personal data.

## Related blocks

- [Tool](/blocks/tool): one tool, made of your own blocks.
- [MCP Tools](/blocks/mcp-tools): the tools of a remote MCP server.
- [Lazy Tools](/blocks/lazy-tools): tools the model searches for and loads when it needs them.
- [Tool Approval](/blocks/tool-approval): answers a call the run held.
- [Memory](/blocks/memory): keeps the conversation in your database.
- [Compactor](/blocks/compactor) and [Custom Compaction](/blocks/custom-compaction): keep a long conversation inside the context window.
- [LLM Call](/blocks/llm-call): one model call, no tools.
