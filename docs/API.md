# API reference

Base URL: `http://127.0.0.1:8080` (or your deployment). All request/response bodies are JSON.
Body limit: **10 MB** (`413` above it).

## Contents

- [Authentication](#authentication)
- [Endpoints](#endpoints)
- [OpenAI chat completions](#openai-chat-completions)
- [Anthropic messages](#anthropic-messages)
- [Streaming formats](#streaming-formats)
- [Models](#models)
- [Health and readiness](#health-and-readiness)
- [Errors](#errors)
- [Response headers](#response-headers)
- [Limits](#limits)

---

## Authentication

| Client style | Header |
| :--- | :--- |
| OpenAI SDK / curl | `Authorization: Bearer O2P-...` |
| Anthropic SDK / curl | `x-api-key: O2P-...` |

Keys are created in **Dashboard → API Keys** (`O2P-` prefix, per-key RPM/TPM/token budgets, model
allowlist, expiry, instant revoke). The master key is generated on first boot.

`GET /v1/models`, `/healthz` and `/readyz` are public; everything else requires a valid key.
Key failures: `401` (missing/unknown), `403` (disabled, expired, or model not allowed).

---

## Endpoints

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/v1/chat/completions` | key | OpenAI-compatible chat, streaming or not |
| `POST` | `/v1/messages` | key | Anthropic Messages-compatible chat, streaming or not |
| `GET` | `/v1/models` | public | Discovered models with capabilities |
| `GET` | `/v1/models/:id` | public | Single model (triggers a catalog sync on miss) |
| `GET` | `/healthz` | public | Liveness |
| `GET` | `/readyz` | public | Readiness (routes + models + bridge) |
| `*` | `/api/*` | admin session | Dashboard API |
| `GET` | `/` | public | Dashboard SPA |

---

## OpenAI chat completions

`POST /v1/chat/completions`

### Supported request fields

| Field | Notes |
| :--- | :--- |
| `model` | Clean id (`big-pickle`) or raw upstream id (`big-pickle`, `nemotron-3.5-super-vl-free`) |
| `messages` | `system`/`user`/`assistant`/`tool`; content may be a string or multimodal parts |
| `stream` | `true` → SSE; `false`/absent → aggregated JSON |
| `tools`, `tool_choice` | Client tools are preserved; missing CLI core tools are appended and filtered from the response |
| `temperature`, `top_p`, `max_tokens` | Forwarded |
| `presence_penalty`, `frequency_penalty`, `response_format` | Forwarded |
| `reasoning_effort` | `low` \| `medium` \| `high` |
| `thinking` | Upstream thinking config (Anthropic-style object) |
| `thinking_level` | **Extension**: `off` \| `low` \| `medium` \| `high` \| `max` → maps to effort + budget |

> Unsupported fields are dropped rather than rejected: `stop`, `n`, `seed`, `logprobs`, `user`,
> `parallel_tool_calls`, `stream_options`, `max_completion_tokens`.

### Multimodal content

```json
{"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}}
```
Base64 data URLs and public `http(s)` URLs are both accepted (max body 10 MB).

### Non-streaming response

```json
{
  "id": "chatcmpl-…",
  "object": "chat.completion",
  "created": 1792240000,
  "model": "big-pickle",
  "choices": [{
    "index": 0,
    "message": {
      "role": "assistant",
      "content": "Hello!",
      "reasoning_content": "The user greeted me…",
      "tool_calls": [{ "id": "call_1", "type": "function",
                       "function": { "name": "my_tool", "arguments": "{\"x\":1}" } }]
    },
    "finish_reason": "stop"
  }],
  "usage": { "prompt_tokens": 42, "completion_tokens": 7, "total_tokens": 49,
             "completion_tokens_details": { "reasoning_tokens": 12 } }
}
```

`finish_reason` is `tool_calls` only when a client tool survived; injected CLI tools are removed from
the response and downgrade it to `stop`.

---

## Anthropic messages

`POST /v1/messages`

### Supported request fields

| Field | Mapping |
| :--- | :--- |
| `system` | String or text blocks → one system message |
| `messages[].content` | Text, `image` (base64 **or** url), `tool_use`, `tool_result` |
| `tools[].input_schema` | → `function.parameters` |
| `tool_choice` | `auto` → `auto`, `any` → `required`, `{type:"tool",name}` → named function |
| `temperature`, `top_p`, `max_tokens` | Forwarded |
| `thinking` | `{type:"enabled",budget_tokens}` → effort + thinking config |
| `stop_sequences` | → `stop` (first 4) |
| `top_k`, `metadata` | Ignored (no upstream equivalent) |

### Non-streaming response

```json
{
  "id": "msg_…",
  "type": "message",
  "role": "assistant",
  "model": "glm-5.3-flash",
  "content": [
    { "type": "thinking", "thinking": "…" },
    { "type": "text", "text": "…" },
    { "type": "tool_use", "id": "call_1", "name": "my_tool", "input": {"x": 1} }
  ],
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "usage": { "input_tokens": 120, "output_tokens": 45 }
}
```

Block order is always thinking → text → tool_use. Anthropic-style thinking signatures are not
synthesized (the upstream does not provide them).

---

## Streaming formats

### OpenAI (`stream: true`)

```
data: {"id":"chatcmpl-…","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"reasoning_content":"…"}}]}

data: {"id":"chatcmpl-…","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Hi"}}]}

data: {"id":"chatcmpl-…","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: [DONE]
```

### Anthropic (`stream: true`)

```
event: message_start
data: {"type":"message_start","message":{…,"usage":{"input_tokens":0,"output_tokens":0}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"…"}}

event: content_block_start
data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"…"}}

event: content_block_stop
data: {"type":"content_block_stop","index":1}

event: content_block_start
data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"call_1","name":"my_tool","input":{}}}

event: content_block_delta
data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"x\":1}"}}

event: content_block_stop
data: {"type":"content_block_stop","index":2}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":45}}

event: message_stop
data: {"type":"message_stop"}
```

If the upstream stream fails after headers are sent, the gateway emits a terminal error frame (OpenAI:
`data: {"error":{…}}` then `[DONE]`; Anthropic: `event: error`) and closes the connection.

---

## Models

### `GET /v1/models`

```json
{
  "object": "list",
  "data": [{
    "id": "nemotron-3.5-super-vl",
    "object": "model",
    "created": 1792240000,
    "owned_by": "opencode-zen",
    "context_window": 1048576,
    "max_output": 32000,
    "modalities": ["text", "image"],
    "supports_vision": true,
    "supports_reasoning": true,
    "supports_tools": true,
    "is_free": true
  }]
}
```

Model ids are exposed with the documented `-free` / `_free` suffix stripped. Both the clean id and the
raw upstream id are accepted on input, case-insensitively.

### `GET /v1/models/:id`

Same object for one model; a miss triggers a single upstream catalog sync before returning `404`.

---

## Health and readiness

### `GET /healthz` (liveness — always 200 while the process lives)

```json
{
  "status": "ok",
  "service": "OpenCode2API",
  "uptime_seconds": 42,
  "cli_version": "2.1.4",
  "models_count": 8,
  "egress_ready": true,
  "bun_bridge": { "state": "ready", "ready": true }
}
```

### `GET /readyz` (traffic gating)

`200` when ≥1 egress route, ≥1 model and (for free tier) a ready bridge; otherwise `503`:

```json
{
  "status": "ready",
  "models_count": 8,
  "egress": { "mode": "auto", "ready_routes": [{"id": "direct", "type": "direct"}],
              "proxies_configured": 0, "allow_direct": true },
  "upstream_quota": { "blocked": false },
  "queue": { "active": 0, "queued": 0 },
  "bun_bridge": { "required": true, "ready": true }
}
```

---

## Errors

### OpenAI dialect

```json
{ "error": { "message": "…", "type": "…", "code": 429 } }
```

### Anthropic dialect

```json
{ "type": "error", "error": { "type": "rate_limit_error", "message": "…" } }
```

| Status | `type` | Meaning |
| ---: | :--- | :--- |
| 400 | `invalid_request_error` / — | Bad JSON; unsupported model in free-only mode |
| 401 | `authentication_error` / — | Missing/invalid key; paid model without Zen key |
| 403 | `permission_error` / — | Key disabled, expired, or model not in allowlist |
| 413 | — | Body over 10 MB (message only, no `type`) |
| 429 | `rate_limit_error` / `free_tier_rate_limit` / `queue_full` | Key budget, upstream quota, or admission control |
| 502 | `upstream_unavailable` / `upstream_stream_error` | Upstream/proxy failure after retries |
| 503 | `bun_bridge_unavailable` / `no_egress_route` | Missing CLI runtime or no usable route |
| 504 | `upstream_timeout` | Deadline expired before any response headers |

On upstream quota exhaustion the response includes the real reset:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 41514
x-opencode2api-free-quota-reset: 2026-12-09T18:30:00.000Z
x-opencode2api-upstream-error: FreeUsageLimitError
```

---

## Response headers

| Header | Meaning |
| :--- | :--- |
| `x-opencode2api-resolved-model` | Model id the gateway served |
| `x-opencode2api-upstream-model` | Model id sent upstream |
| `x-opencode2api-fallback` | `requested -> served` when a fallback happened |
| `x-zen-model` | Upstream-reported model, when present |
| `x-opencode2api-free-quota-reset` | ISO timestamp of the upstream quota reset (429 only) |

---

## Limits

| Limit | Value |
| :--- | :--- |
| Request body | 10 MB |
| Response stream idle timeout | 60 s without a chunk |
| Total request deadline | 90 s (until headers are committed) |
| Per-attempt connect timeout | 30 s (5 s for proxy routes) |
| Concurrency | 8 global / 4 per key |
| Queue | 100 waiters / 15 s max wait |
| SSE heartbeat | none — long generations rely on the upstream's own comment frames |
