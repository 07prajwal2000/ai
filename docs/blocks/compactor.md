---
title: Compactor
description: The Compactor block keeps a long conversation inside the model's context window, with a sliding window or a summary, on an Agent's Compaction handle or on its own before an LLM Call.
---

# Compactor

Shortens a conversation that is getting close to the model's context window: it drops the oldest messages, or replaces them with a summary. Wire it to an [Agent](/blocks/agent)'s **Compaction** handle, where it runs before every step, or run it on its own before an [LLM Call](/blocks/llm-call).

## When to use it

- Long chats, or agents that take many tool steps, that would otherwise outgrow the context window or get slow and costly.
- **sliding window** is free and instant: it keeps the newest messages. **summarize** keeps the gist of what it drops, at the cost of one model call.
- Wire several to the Agent: they run one after another, in handle order. A common pair is a summary at 80% and a sliding window at 95% as a last resort.
- Need a rule of your own? Use [Custom Compaction](/blocks/custom-compaction).

## Inputs

| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Operation | No | `agent` | `agent` hands the Agent a strategy; `run` compacts **Messages** now |
| Strategy | No | `sliding window` | `sliding window` or `summarize` |
| Threshold | No | `0.7` sliding window, `0.8` summarize | Compact once this share of the context window is in use, from `0` to `1` |
| Max messages (sliding window) | No | | Keep at most this many of the newest messages |
| Max tokens (sliding window) | No | Half the context window | Keep the newest messages that fit in about this many tokens |
| Keep steps (summarize) | No | `3` | The latest model steps that stay word for word |
| AI integration, Model (summarize) | No | The agent's model | A cheaper model to write the summary. Needed with `run` |
| Summary prompt (summarize) | No | A built-in prompt | Instructions for the summary |
| Messages (run) | Yes, to run | | Code that returns the AI SDK messages to compact |
| Context window (run) | No | `128000` | The model's context window, in tokens. On an Agent, its own **Context window** setting counts |
| Record content in traces (summarize) | No | Off | Adds the summary call's messages and answer to the trace |
| Traces destination | No | | An observability integration that also gets this block's trace steps. See [Send traces to a destination](#send-traces-to-a-destination) |

## Outputs

| Handle | When | Output |
| :--- | :--- | :--- |
| `source` | agent | The strategy, for the Agent's **Compaction** handle |
| `source` | run | `{ messages, event, persist }` |

- `messages` is the compacted list, or the same list when nothing was over the threshold.
- `event` says what happened: `{ type: "compaction", strategy, before, after, ... }`, or `null`.
- `persist` holds a summary to save with [Memory](/blocks/memory)'s **Summary**, `[]` when there is none.

## Example

On an Agent, summarizing with a cheaper model:

```
Agent ── compaction → Compactor (Strategy: summarize, AI integration: openai, Model: gpt-4o-mini)
      └ memory     → Memory (Thread id: js:getRequestBody().chatId)
```

Before an LLM Call:

```
Memory (load) → Compactor (Operation: run, Messages: return input, Max messages: 40)
              → LLM Call (Messages: return input.messages, Prompt: …)
```

With a summary, keep it for the next turn too:

```
Memory (load) → Compactor (run, summarize, AI integration: openai) → LLM Call → Memory (save, Summary: the Compactor's persist, Messages: …)
```

The `event` of a summary:

```json
{ "type": "compaction", "strategy": "summarize", "summarized": 38, "before": 101200, "after": 6400 }
```

## How it behaves

- On an Agent it runs before every step, and only acts once the threshold is reached. The token count is the last model call's input and output tokens, or an estimate of about four characters a token before the first call.
- **sliding window** keeps every system message, the latest user message and the newest messages that fit. A cut that would open with tool results moves back to the call that made them.
- **summarize** replaces everything before the latest user message, and all but the last **Keep steps** steps after it, with one user message that starts `Summary of the earlier conversation:`. A later summary covers the earlier one.
- It never drops a system message or the latest user message, and never splits a tool call from its result. A result that would, or a summary call that fails, leaves the conversation as it was and records the error in the event.
- The Agent sends the compacted messages to the model from then on. What it saves to [Memory](/blocks/memory) is unchanged: every message, plus the summary, flagged, so the next load starts from it.
- Each compaction shows in the step's `compactions` (On step, the SSE `step` event, `steps`) and as a `compaction <strategy>` step in the [trace](/concepts/tracing).

See [Compaction](/concepts/compaction) for the rules every strategy follows.

## Send traces to a destination

Pick a **Traces destination** to also send this block's trace steps to an observability tool made for AI, such as Langfuse, apart from where the rest of your project's traces go. The list shows the project's observability integrations that can take traces. You do not need tracing turned on for the route.

- With **Operation** `run`, the `compaction <strategy>` step is sent, with the summary's model call inside it.
- On an Agent, the Agent's own **Traces destination** gets the compaction step, and the summary call too when the agent's model writes it. When the Compactor has its own **AI integration**, set the destination on the Compactor to send that call.

Left empty, nothing changes.

The summary call's messages and answer are left out unless the Compactor's **Record content in traces** is on. Turn it on only when the destination may hold that data: it can include personal data.

## Related blocks

- [Agent](/blocks/agent): runs it through its **Compaction** handle.
- [Custom Compaction](/blocks/custom-compaction): your own strategy, from a chain or code.
- [Memory](/blocks/memory): keeps the conversation.
