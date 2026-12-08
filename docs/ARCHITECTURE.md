# Architecture

> Deep dive into how OpenCode2API turns an OpenCode CLI session into an OpenAI/Anthropic compatible
> service. For the user-facing pitch see the [README](../README.md).

## Contents

- [Process model](#process-model)
- [Module map](#module-map)
- [Request lifecycle](#request-lifecycle)
- [The upstream gate](#the-upstream-gate)
- [Egress routing](#egress-routing)
- [Bun TLS bridge](#bun-tls-bridge)
- [Quota gate](#quota-gate)
- [Admission and budgets](#admission-and-budgets)
- [State and persistence](#state-and-persistence)
- [Failure taxonomy](#failure-taxonomy)
- [Security](#security)
- [Extension points](#extension-points)

---

## Process model

```mermaid
flowchart TB
  subgraph P1["Node process (server/index.js)"]
    H["http.Server"]
    P["proxy.js handlers"]
    E["egress.js"]
    D["discovery.js"]
    K["keys / metrics / config"]
    H --> P --> E
    P --> D
    P --> K
  end
  subgraph P2["Bun child (bunProxy.js)"]
    B["Bun.serve on loopback"]
  end
  P -- "HTTP + proxy header" --> B
  B -- "TLS w/ CLI fingerprint" --> Z["opencode.ai"]
  E -- "CONNECT / SOCKS5" --> Z
```

- **One Node process**, zero runtime dependencies. It serves the API, the dashboard and the
  supervisor logic.
- **One supervised Bun child**, started only when the upstream is the official OpenCode host. It is
  spawned from the OpenCode CLI binary with `BUN_BE_BUN=1`, bound to a reserved loopback port with a
  per-process token, and restarted on repeated transport failures.
- **No external database.** State is JSON on disk, written atomically (temp file + rename, mode
  `0600`). This keeps the project auditable and single-binary deployable.

## Module map

| File | Responsibility |
| :--- | :--- |
| `server/index.js` | HTTP routing, static dashboard, health/readiness, body limits, graceful shutdown |
| `server/proxy.js` | Inference pipeline for both dialects: validation, normalization, retries, SSE translation, usage |
| `server/identity.js` | Canonical session id, project hash, upstream headers, CLI version |
| `server/tools.js` | Byte-exact CLI core tool schemas + merge policy (client tools win) |
| `server/upstreamContext.js` | `<env>` block synthesis and injection |
| `server/bunBridge.js` | CLI discovery, bridge lifecycle, health probes, restart policy, proxy header encoding |
| `server/bunProxy.js` | Bun-side relay: isolated `FetchSession`, proxy binding, streaming passthrough |
| `server/egress.js` | Proxy parsing, CONNECT/SOCKS5 agents, route selection, health, quota cooldowns |
| `server/proxyDiscovery.js` | Public source scraping, screening, 5× verification, pool reconciliation |
| `server/upstreamQuota.js` | `FreeUsageLimitError` state machine (global + per-model) |
| `server/requestQueue.js` | Bounded admission: global/per-key concurrency, waiter queue, release idempotency |
| `server/discovery.js` | Model catalog fetch, `-free` mapping, fallback roster, on-demand sync |
| `server/keys.js` | `O2P-` key store, validation, budgets, rate windows, debounced persistence |
| `server/metrics.js` | Counters, 60 s windows, per-model usage, history samples, recent requests |
| `server/adminRoutes.js` | Dashboard API: auth sessions, keys, settings, proxies, notifications |
| `server/config.js` | Env/config precedence, persistence, password policy, mode migration |
| `server/notifications.js` | In-app notification centre |
| `server/updater.js` | CLI version tracking from npm/GitHub |

## Request lifecycle

### OpenAI dialect — `POST /v1/chat/completions`

1. **Auth (early).** `keys.validateToken` runs before the body is read, so a disabled key never
   buffers 10 MB.
2. **Body.** Bounded JSON parser (10 MB; `413` on overflow, `400` on invalid JSON).
3. **Quota + limits.** `validateAndCheckLimit`: global RPM/TPM, key token budget, model allowlist,
   per-key RPM/TPM windows.
4. **Model resolution.** `discovery.ensureModel` may sync the catalog once; `resolveUpstreamModel`
   maps `nemotron-3.5-super-vl` → `nemotron-3.5-super-vl-free`, stripping only documented suffixes.
5. **Free/paid gates.** `free_only` rejects paid models with `400`; a paid model without a Zen key
   returns `401`.
6. **Free-quota gate.** If the upstream previously reported `FreeUsageLimitError` (and rotating
   proxies are not in play) the request fails fast with the recorded reset.
7. **Normalization.** `sanitizeClientPayload` keeps only supported fields; `tools.mergeTools` merges
   client tools with the CLI core set; `upstreamContext.ensureUpstreamEnv` appends `<env>`.
8. **Route selection.** `egress.selectRoute()` → latency-ranked verified proxy, rotating gateway, or
   direct (subject to `canUseDirectFallback`).
9. **Bridge decision.** For the official upstream + free tier, `bunBridge.ensureReady()` supplies the
   loopback relay; otherwise the request uses a proxied/direct `https` agent.
10. **Attempt loop.** Fresh `ses_…` id and project hash per attempt, admission slot, `stream: true`
    always, per-attempt timeout, then:
    - `200` + SSE → translate and stream;
    - other statuses → classify → cooldown/rotate/retry → terminal error envelope.
11. **Accounting.** Usage (real `include_usage` values when present, otherwise a byte estimate),
    per-key tokens, metrics sample, notification-free.

### Anthropic dialect — `POST /v1/messages`

Same skeleton, with a translation layer in front:

| Anthropic | Internal |
| :--- | :--- |
| `system` (string or text blocks) | one `system` message |
| `content: [{type:"text"}]` | `content: "…"` or text parts |
| `image` (base64 / url) | `image_url` with `data:` or the URL |
| `tool_use` / `tool_result` | `assistant.tool_calls` / `role:"tool"` |
| `tools[].input_schema` | `function.parameters` |
| `tool_choice: auto/any/tool` | `auto` / `required` / named function |
| `thinking.budget_tokens` | `reasoning_effort` + `thinking` |
| `stop_sequences` | `stop` (max 4) |

The response is re-synthesized: `message_start` → content blocks (thinking → text → tool_use, in that
order) → `message_delta` (`stop_reason`) → `message_stop`. Parallel tool calls are buffered and
emitted as **complete sequential blocks**, because Anthropic content blocks cannot interleave.

## The upstream gate

The official endpoint only serves the free tier to something that looks like the CLI. The gateway
reproduces five invariants (see `identity.js`, `tools.js`, `upstreamContext.js`):

| Invariant | Notes |
| :--- | :--- |
| `User-Agent: opencode/latest/<version>/cli` | Version default `2.1.4`, hot-reloaded by `updater.js` |
| Canonical `ses_<12 hex><14 base62>` | Descending ms timestamp inverted, base62 tail |
| `sha256(project)[:20]` project hash | 40 hex chars, sent as `x-opencode-project` |
| Core tools present and byte-exact | `shell`, `edit`, `glob`, `grep`, `read`; client definitions take precedence |
| `<env>` block in the system prompt | `Working directory`, workspace root, git flag, platform |
| Upstream `stream: true` | Non-streaming clients are aggregated server-side |

Deliberately **not** sent: `x-opencode-request`, `prj_*` project ids, and legacy session-affinity
headers — each of those is known to trip the gate.

## Egress routing

```text
candidates = rotating gateway (if enabled)
           | proxies (manual + auto)    ← EGRESS_MODE
           | direct                     ← only if allowed
```

- **Verification.** A route becomes usable only after five consecutive TLS probes (5 s each); a
  manual entry is also seeded 5/5. Two failed sweeps prune an automatic route; manual routes are never
  all removed.
- **Ranking.** Verified routes are sorted by measured latency; the top slice is round-robined.
- **Rotation modes.** Per-route agents keep TLS end-to-end to the upstream (proxies see SNI, never
  prompt content). `https://` proxies wrap the CONNECT in TLS; SOCKS5 uses a hand-rolled
  method/auth/connect state machine.
- **Rotating gateway.** `keepAlive: false` plus per-connection session-token injection and
  `Connection: close`, so every request gets a fresh exit IP. A rotating gateway is never quota-cooled
  or marked down by one bad exit node.
- **Cooldowns.** `quota` cools the exit (and same-host/same-credential siblings) until the upstream
  reset; `proxy_down` backs off exponentially; `retry` opens the route after three soft failures.
- **Failure isolation.** A proxy that returns a non-API payload (HTML captive portal, etc.) is
  treated as a proxy failure and pruned, not as an upstream error.

## Bun TLS bridge

Node's TLS stack has a distinct fingerprint; the upstream rejects it. The bridge reuses the Bun
runtime shipped inside the OpenCode CLI:

1. `findCliBinary` resolves the CLI (env override, PATH, Windows npm dirs).
2. A loopback port is reserved, a random token minted, and the CLI spawned with `BUN_BE_BUN=1`.
3. The child serves `/__health` (unauthenticated) and `/inference/*` (token-checked).
4. Node posts the original path/headers/body plus:
   - `x-opencode2api-bridge-token`
   - `x-opencode2api-bridge-proxy` (base64url proxy URL, optional)
   - `x-opencode2api-timeout-ms` (full stream deadline, not the connect timeout)
   - `x-opencode2api-force-rotate` (fresh exit IP on 429)
5. Bun builds an isolated `Bun.FetchSession` **with the proxy bound in the constructor**, forwards
   hop-by-hop-filtered headers, and streams the response back. Proxy failures are tagged so Node
   rotates the route instead of pruning the pool.
6. Two loopback transport failures kill and restart the child with capped backoff; a parent-PID
   watchdog prevents orphans.

If the bridge is unavailable, free-tier requests return `503 bun_bridge_unavailable` with guidance;
non-official upstreams bypass it entirely.

## Quota gate

`FreeUsageLimitError` is a property of the shared anonymous bucket, not of one route. The gate:

- arms only on `429`/`403` bodies containing that exact error;
- remembers the upstream `Retry-After` (capped at 7 days), never shortens an existing reset;
- records both a **global** block and a per-model entry, so any free model is rejected consistently;
- is bypassed by rotating proxies (new exit IP) and by a real Zen key;
- is cleared **only** for the specific model on a completed response — never globally, and never on a
  failure (a failure is not evidence of recovery).

## Admission and budgets

| Limit | Default | Behaviour |
| :--- | :--- | :--- |
| Global concurrency | 8 | Beyond this, requests queue |
| Per-key concurrency | 4 | One noisy key cannot starve the gateway |
| Queue length | 100 | Overflow → immediate `429` + `Retry-After` |
| Queue wait | 15 s | Expired waiter → `429`, slot released exactly once |
| Attempt timeout | 30 s | Connect/headers phase only (5 s for proxy routes) |
| Request deadline | 90 s | Survives until headers are committed; then the stream watchdog owns stalls |
| Stream idle watchdog | 60 s | No chunk for 60 s → abort, error frame, route quarantine |
| Retries | 2 (+3 max) | Plus bounded quota/transport failover budgets |

## State and persistence

| File | Contents | Written by |
| :--- | :--- | :--- |
| `data/config.json` | Effective settings | `config.js` |
| `data/keys.json` | `O2P-` keys, budgets, counters | `keys.js` (debounced 250 ms) |
| `data/models.json` | Discovered catalog + timestamp | `discovery.js` |
| `data/stats.json` | Counters, recent requests, history | `metrics.js` (debounced 500 ms) |
| `data/notifications.json` | Last 100 in-app events | `notifications.js` |
| `data/admin-password.txt` | Generated dashboard password | `config.js` |

All writes go through `mkdir -p` (0700) + temp file (0600) + `rename` — a crash leaves the previous
consistent file, never a half-written one. `SIGTERM`/`SIGINT` drain the HTTP server, flush keys and
metrics, stop discovery and the bridge, then exit (15 s hard cap).

## Failure taxonomy

`egress.classifyUpstreamFailure(status, body)` drives every routing decision:

| Class | Trigger | Action |
| :--- | :--- | :--- |
| `quota` | 429, or 403 mentioning quota/free usage/capacity | Record quota, rotate route, fail fast on global exhaustion |
| `region` | 403 mentioning `RegionError` | Treat the route as unusable for that model |
| `transient` | 0/408/425/5xx, socket errors | Retry within budget on the next route |
| `fatal` | 400/401/404/405/409/413/422 | Return to the client immediately, no retry |

## Security

- **Static server**: traversal-normalized, containment-checked, dotfiles banned, MIME allowlist,
  `nosniff`, strict CSP on HTML.
- **Admin**: in-memory 24 h sessions, 5-failures/5-minutes IP throttle, timing-safe comparisons,
  password strength policy, masked secrets on read.
- **API keys**: prefix `O2P-`, per-key limits, allowlist, expiry, instant disable; stored `0600`.
- **Egress credentials**: masked in status/settings, never logged in full, forwarded only inside the
  loopback bridge header.
- **Container**: non-root, no capabilities, loopback bind by default, fail-closed egress option.

Known trade-offs (planned for 4.2): keys are stored in plaintext on disk rather than hashed, and the
dashboard session token lives in `localStorage` on the client.

## Extension points

| Goal | Where |
| :--- | :--- |
| Support another dialect (e.g. Responses API) | new handler in `proxy.js`, reuse the attempt loop |
| Change the fingerprint | `identity.js` + `tools.js` + `upstreamContext.js` |
| Add an egress policy | `egress.selectRoute` / `getRoutableRoutes` |
| Add a limit | `requestQueue` limits, `keys.js` budgets |
| Add telemetry | `metrics.recordRequest` + `adminRoutes` |
| Add a dashboard page | `client/src/pages` + a route in `adminRoutes.js` |
