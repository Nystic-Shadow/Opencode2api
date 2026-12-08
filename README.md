<div align="center">

<img src="docs/hero.svg" alt="OpenCode2API — OpenCode CLI to OpenAI & Anthropic API" width="100%"/>

<br/>

[![Version](https://img.shields.io/badge/version-4.0.0-2fbc5b?style=for-the-badge&labelColor=04121a)](CHANGELOG.md)
[![License](https://img.shields.io/badge/license-MIT-00e5ff?style=for-the-badge&labelColor=04121a)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?style=for-the-badge&logo=node.js&logoColor=white&labelColor=04121a)](https://nodejs.org/)
[![Free Tier](https://img.shields.io/badge/OpenCode-free%20tier-2fbc5b?style=for-the-badge&labelColor=04121a)](#-the-free-tier-model)
[![Self Hosted](https://img.shields.io/badge/self--hosted-Docker-2496ED?style=for-the-badge&logo=docker&logoColor=white&labelColor=04121a)](docker-compose.yml)

<br/>

**One local endpoint. Every OpenAI and Anthropic client. OpenCode's free models.**

OpenCode2API sits between your tools (Cursor, Claude Code, Continue, LibreChat, LiteLLM, any SDK)
and OpenCode Zen's free tier — speaking standard `OpenAI` and `Anthropic` on the client side,
and the authentic **OpenCode CLI 2.x wire fingerprint** on the upstream side.

[Quickstart](#-quickstart) · [How it works](#-how-it-works) · [API](docs/API.md) · [Configuration](docs/CONFIGURATION.md) · [Architecture](docs/ARCHITECTURE.md) · [Troubleshooting](docs/TROUBLESHOOTING.md)

</div>

---

> [!WARNING]
> **Educational / research project.** OpenCode2API demonstrates API translation, SSE protocol bridging,
> loopback TLS-fingerprint matching, proxy-pool lifecycle management and quota-aware routing.
> It is **not affiliated with OpenCode**. You are responsible for complying with the upstream terms of
> service, the laws of your jurisdiction, and the policies of any proxy provider you configure.
> The anonymous `Bearer public` tier is rate-limited and quota-metered by the upstream — this project
> does not grant you entitlements you would not otherwise have.

---

## 📖 Table of contents

<details open>
<summary><b>Expand</b></summary>

- [Why this exists](#-why-this-exists)
- [The free-tier model](#-the-free-tier-model)
- [How it works](#-how-it-works)
- [Feature grid](#-feature-grid)
- [Quickstart](#-quickstart)
- [Configuration](#-configuration)
- [API surface](#-api-surface)
- [Dashboard](#-dashboard)
- [Reliability model](#-reliability-model)
- [Security posture](#-security-posture)
- [Troubleshooting](#-troubleshooting)
- [Project layout](#-project-layout)
- [Roadmap](#-roadmap)
- [Docs](#-docs)
- [License](#-license)

</details>

---

## 🎯 Why this exists

OpenCode's models are available through the **OpenCode CLI**, whose free tier is gated: the upstream
inspects the wire request (user agent, canonical session id, injected core tools, an `<env>` block
and streaming mode). Third-party clients — Cursor, Claude Code, Continue, LibreChat, plain SDKs —
cannot reproduce that fingerprint, so they get `403 FreeTierError` even though the tier is free.

OpenCode2API is **an adapter, not a new provider**. It keeps the client side boring and standard,
and reproduces the CLI side faithfully:

| Problem | What OpenCode2API does |
| :--- | :--- |
| Clients can't use OpenCode free models | Serves OpenAI `/v1/chat/completions` + Anthropic `/v1/messages` |
| Node TLS fingerprint is rejected | Relays that one hop through the CLI's embedded **Bun** runtime |
| Clients don't send CLI internals | Injects canonical session id, project hash, core tools, `<env>` context |
| Free tier is IP-rate-limited | Verified egress pool, rotating proxy, or direct residential IP |
| Upstream gates change | CLI version is tracked and hot-swapped without a restart |

> **This project is deliberately OpenCode-focused.** It is not a multi-provider router and has no
> plans to become one: the value is fidelity to the OpenCode CLI wire contract, the free tier, and
> keeping a single dependency surface small enough to audit.

---

## 💸 The free-tier model

OpenCode's anonymous tier authenticates with `Authorization: Bearer public` and is metered **per exit IP**
and by a **shared daily bucket**. That produces three deployment realities:

| Situation | Result | Recommended setup |
| :--- | :--- | :--- |
| Local machine / residential ISP | ✅ Full free quota, 2–4 s responses | Run it locally — zero config |
| Cloud VPS with datacenter IP | ⚠️ `FreeUsageLimitError` (429) early | Rotating proxy, or a real Zen key |
| Cloud VPS + verified proxy pool | ✅ Works while routes stay healthy | `EGRESS_MODE=auto` + proxy discovery |
| You have an OpenCode Zen key | ✅ No IP quota at all | `OPENCODE_ZEN_KEY` in `.env` |

```text
FreeUsageLimitError  →  HTTP 429 + Retry-After: <upstream reset>
```

When that exact error appears, it is a **global** bucket for that IP: rotating more proxies does not
help. v4 recognizes it, records the real reset time, and fails fast with `Retry-After` instead of
burning twenty route failovers first. `Retry-After` is surfaced to your client unchanged.

---

## ⚙️ How it works

```mermaid
flowchart LR
  subgraph Client["Client side — standard protocols"]
    SDK["OpenAI SDK / Cursor / Continue"]
    ANT["Anthropic SDK / Claude Code"]
  end

  subgraph GW["OpenCode2API :8080"]
    R["Router<br/>/v1/chat/completions<br/>/v1/messages"]
    N["Normalizer<br/>tools · reasoning · vision"]
    Q["Admission queue<br/>deadline · per-key limits"]
    E["Egress selector<br/>pool · rotating · direct"]
    B["Bun TLS bridge<br/>CLI fingerprint"]
  end

  SDK --> R
  ANT --> R
  R --> N --> Q --> E
  E -->|free tier + official upstream| B
  E -->|custom upstream| U
  B -->|opencode/latest/x.y.z/cli| Z[(opencode.ai)]
  U --> Z
  Z -->|SSE| R
```

**The five gate invariants** (see [`server/identity.js`](server/identity.js), [`server/tools.js`](server/tools.js), [`server/upstreamContext.js`](server/upstreamContext.js)):

| # | Invariant | Implementation |
| :-: | :--- | :--- |
| 1 | `User-Agent: opencode/latest/<ver>/cli` | Version is discovered from npm/GitHub and hot-reloaded |
| 2 | Canonical `ses_<12 hex><14 base62>` session id | Descending-timestamp identifier, minted per attempt |
| 3 | Core CLI tools `shell` `edit` `glob` `grep` `read` | Byte-exact schemas injected; client tools take precedence |
| 4 | `<env>` block in the system message | Appended without replacing the caller's prompt |
| 5 | Upstream always `stream: true` | Non-streaming clients get an aggregated response |

**Request lifecycle (happy path):**

```text
POST /v1/chat/completions
  ├─ key validation (O2P-…) — disabled / expired / model allowlist / budgets
  ├─ free-tier gate check (FreeUsageLimitError cooldown)
  ├─ model resolve → upstream id  (nemotron-3.5-super-vl → nemotron-3.5-super-vl-free)
  ├─ tool merge (client tools + missing CLI core tools)
  ├─ admission queue (global 8 · per-key 4 · max 100 waiting · 15 s wait)
  ├─ route select (latency-ranked pool → direct, or the Bun bridge for free tier)
  ├─ upstream SSE  ──►  translate  ──►  client SSE (reasoning, text, tool deltas)
  └─ usage recorded (tokens, latency, model, key, reasoning tokens)
```

---

## ✨ Feature grid

<table>
<tr>
<td align="center" width="33%">

### 🆓 Free tier

No account, no card. Anonymous `Bearer public` with a real CLI fingerprint. Optional Zen key for
paid models and unlimited concurrency.

</td>
<td align="center" width="33%">

### 🧬 CLI parity

Canonical session ids, project hashes, core tool schemas, `<env>` block, and the exact
`opencode/latest/<version>/cli` UA.

</td>
<td align="center" width="33%">

### 🔁 Dual protocol

Native OpenAI `/v1/chat/completions` **and** Anthropic `/v1/messages`, including full SSE
event sequences for both.

</td>
</tr>
<tr>
<td align="center">

### 🧠 Reasoning streams

`reasoning_content` for OpenAI clients; `thinking` + `thinking_delta` blocks for Anthropic
clients — streamed interleaved, never buffered.

</td>
<td align="center">

### 🛠️ Tool calling

Client tools are preserved and forwarded; injected CLI tools are filtered out of the response
so your agent never sees a phantom `shell` call.

</td>
<td align="center">

### 🖼️ Vision in

OpenAI `image_url` (base64 **and** URL) and Anthropic `image` blocks, mapped to the upstream
multimodal shape.

</td>
</tr>
<tr>
<td align="center">

### 🌐 Egress that recovers

Verified proxy pool (5 consecutive probes), single rotating gateway, or direct. Quota, transport
and bridge failures each get their own failover policy.

</td>
<td align="center">

### ⏱️ Deadline-aware

Per-attempt connect timeout, total request deadline, 60 s stream-idle watchdog, and a deadline that
**does not** cut a healthy long generation.

</td>
<td align="center">

### 🔑 Scoped O2P keys

Per-key RPM, TPM, total token budgets, model allowlists, expiry, instant revoke — plus a master key
generated on first boot.

</td>
</tr>
<tr>
<td align="center">

### 📊 Control plane

React dashboard: live RPM/TPM, success rate, latency, per-model usage, request stream, interactive
playground with vision, key management, model discovery, proxy diagnostics.

</td>
<td align="center">

### 🔎 Model discovery

Live catalog from OpenCode Zen + `models.opencode.ai`, `-free` suffix stripping, bidirectional
mapping, on-demand refresh and a verified fallback roster.

</td>
<td align="center">

### 🐳 Ships as a container

Multi-stage build, non-root runtime, liveness/readiness split, loopback-only by default,
fail-closed egress defaults.

</td>
</tr>
</table>

---

## 🚀 Quickstart

### Option A — local (best free quota)

```bash
git clone https://github.com/Nystic-Shadow/Opencode2api.git
cd Opencode2api
```

**Requirements**

| Tool | Why |
| :--- | :--- |
| Node.js **22+** | Runs the gateway |
| OpenCode CLI | Provides the Bun runtime used for the free-tier TLS hop: `npm install -g @opencode/cli@2.1.4` |
| (optional) Docker | Container deployment |

```bash
# 1. set a dashboard password (12+ chars — weak values are rejected)
#    Windows PowerShell:
$env:DASHBOARD_PASS="ChangeMe-Str0ng-Passphrase"
#    Linux / macOS:
export DASHBOARD_PASS="ChangeMe-Str0ng-Passphrase"

# 2. run
npm start
```

Open **http://127.0.0.1:8080** → sign in → the dashboard prints the master `O2P-…` key on the
**API Keys** page. API base URL: `http://127.0.0.1:8080/v1`.

> The dashboard password is also written to `data/admin-password.txt` when generated. A weak
> persisted password is regenerated automatically on boot.

### Option B — Docker Compose

```bash
cp .env.example .env      # set DASHBOARD_PASS to a strong value
docker compose up -d --build
```

```yaml
# .env
PORT=8080
DASHBOARD_USER=admin
DASHBOARD_PASS=ChangeMe-Str0ng-Passphrase
EGRESS_MODE=auto
ALLOW_DIRECT_FALLBACK=false
```

The container runs as **uid 1000** and binds to **127.0.0.1** by default. Make the data volume
writable by that uid:

```bash
sudo chown -R 1000:1000 ./data
```

### Option C — reverse proxy / PaaS (Dokploy, Coolify, Railway)

1. Point the platform at this repository, build type **Dockerfile**, port `8080`.
2. Set `DASHBOARD_USER`, `DASHBOARD_PASS`, and either `PROXIES=…` or `ROTATING_PROXY_URL=…`.
3. Put TLS in front (Caddy/nginx/Cloudflare). The app itself serves plain HTTP.

### Option D — zero-cost public URL

```bash
npx cloudflared tunnel --url http://127.0.0.1:8080
```

Use the generated `https://…trycloudflare.com` URL as your API base — traffic still leaves through
your own connection.

---

## 🔧 Configuration

Everything is driven by environment variables (shell wins over `.env`, which wins over cached
`data/config.json`) and can be edited live in the dashboard.

| Variable | Default | What it does |
| :--- | :--- | :--- |
| `PORT` | `8080` | HTTP port |
| `DASHBOARD_USER` / `DASHBOARD_PASS` | `admin` / *generated* | Dashboard login. Weak passwords are rejected/regenerated |
| `OPENCODE_ZEN_KEY` | — | Real Zen key → authenticated upstream, no IP quota |
| `UPSTREAM_INFERENCE_URL` | OpenCode official | Override for a compatible mirror/test upstream |
| `EGRESS_MODE` | `auto` | `auto` \| `proxy_only` \| `direct` |
| `ALLOW_DIRECT_FALLBACK` | `true` | Allow the host's own IP when no proxy is usable |
| `PROXIES` | — | Comma-separated manual proxies (`http://user:pass@host:port`) |
| `ROTATING_PROXY_ENABLED` / `ROTATING_PROXY_URL` | `false` / — | Single backconnect rotating gateway |
| `AUTO_PROXY_DISCOVERY` | `true` | Discover + verify public HTTP/HTTPS proxies (18 sources) |
| `AUTO_PROXY_TARGET` / `MAX_PROXY_POOL` | `100` / `150` | Pool sizing |
| `REQUEST_TIMEOUT_MS` / `REQUEST_DEADLINE_MS` | `30000` / `90000` | Per-attempt and end-to-end budgets |
| `QUEUE_MAX_CONCURRENT` / `QUEUE_MAX_PER_KEY` | `8` / `4` | Admission control |
| `MAX_RETRIES` / `PROXY_QUOTA_FAILOVERS` | `2` / `20` | Retry and quota-failover budgets |
| `SMART_FALLBACK` | `false` | Allow cross-model failover (off = always serve the exact model) |
| `BUN_BRIDGE_ENABLED` | `true` | Use the CLI's Bun runtime for the official upstream |
| `BUN_BRIDGE_CLI_PATH` | auto-detected | Path to the OpenCode CLI binary |

→ Full reference, tuning notes and precedence rules: **[docs/CONFIGURATION.md](docs/CONFIGURATION.md)**

---

## 🧪 API surface

| Method | Path | Auth | Purpose |
| :--- | :--- | :--- | :--- |
| `POST` | `/v1/chat/completions` | `O2P-…` | OpenAI-compatible chat/stream |
| `POST` | `/v1/messages` | `O2P-…` | Anthropic Messages-compatible chat/stream |
| `GET` | `/v1/models` | public | Discovered model list with capabilities |
| `GET` | `/v1/models/:id` | public | Single model metadata (syncs on miss) |
| `GET` | `/healthz` | public | Liveness (always 200 while the process lives) |
| `GET` | `/readyz` | public | Readiness: routes + models + bridge |
| `GET` | `/api/*` | admin session | Dashboard API |

```bash
# OpenAI — streaming, with reasoning
curl -N http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer O2P-your-api-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"big-pickle","stream":true,
       "messages":[{"role":"user","content":"Explain SSE in 2 sentences."}]}'
```

```bash
# Anthropic — non-streaming
curl http://127.0.0.1:8080/v1/messages \
  -H "x-api-key: O2P-your-api-key" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model":"glm-5.3-flash","max_tokens":200,
       "messages":[{"role":"user","content":"Write a haiku about gateways."}]}'
```

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8080/v1", api_key="O2P-your-api-key")
stream = client.chat.completions.create(
    model="big-pickle",
    messages=[{"role": "user", "content": "Count to 5."}],
    stream=True,
)
for chunk in stream:
    print(chunk.choices[0].delta.content or "", end="", flush=True)
```

Responses carry diagnostic headers: `x-opencode2api-resolved-model`,
`x-opencode2api-upstream-model`, optional `x-opencode2api-fallback`, and
`x-opencode2api-free-quota-reset` on 429.

→ Endpoint schemas, SSE event sequences and error codes: **[docs/API.md](docs/API.md)**

---

## 🖥️ Dashboard

The control plane is a React 19 SPA served from `/` (same origin — no separate port).

| Page | What you get |
| :--- | :--- |
| **Overview** | RPM / TPM, success rate, latency, token totals, per-model usage, recent requests, live charts |
| **Playground** | Chat against any discovered model, SSE typewriter streaming, collapsible reasoning trace, image upload for vision |
| **API Keys** | Create/revoke `O2P-…` keys, RPM/TPM/token budgets, model allowlists, expiry, usage meters |
| **Models** | Discovered catalog with context window, modalities, reasoning/tool flags, one-click resync |
| **Settings** | Admin credentials, CLI fingerprint version, egress pool + rotating proxy + discovery, rate limits, Zen key |

---

## 🛡️ Reliability model

v4's behaviour under failure is explicit rather than incidental:

| Failure | Detection | Response |
| :--- | :--- | :--- |
| Upstream `FreeUsageLimitError` | Body match on 429/403 | Record reset, **fail fast** with real `Retry-After` — no proxy burn |
| Generic upstream 429 | Status class | Cool the route for the window, rotate to the next verified route |
| Proxy transport error | `ECONNREFUSED/RESET`, tunnel codes | Quarantine the route immediately, fail over |
| Upstream 5xx | Status class | Retry within budget on an alternate route |
| Bun bridge died | Loopback transport errors | Recover the child process, fail over, else 503 with guidance |
| Slow/stalled stream | 60 s per-chunk watchdog | Abort, emit an error frame, quarantine the route |
| Client disconnect | `res.close` | Abort the upstream request, release the admission slot |
| Queue saturation | Admission control | `429` + `Retry-After` immediately, never an unbounded wait |
| Upstream deadline | Total request budget | 504 only **before** headers are committed; live streams are left to finish |

Liveness and readiness are separate endpoints: `/healthz` for the container, `/readyz` for traffic
gating (routes + models + bridge). State writes are atomic (temp file + rename, `0600`).

---

## 🔒 Security posture

| Area | v4 behaviour |
| :--- | :--- |
| Container | Runs as `node` (uid 1000); `cap_drop: [ALL]`, `no-new-privileges`, loopback bind by default |
| Dashboard sessions | 24 h in-memory bearer tokens, login throttled (5 failures / 5 min), timing-safe comparison |
| Passwords | 12+ chars, default-like values rejected; weak persisted values are regenerated and synced to `.env` |
| API keys | `O2P-` prefixed, per-key limits, instant revoke; stored `0600` in `data/keys.json` |
| CORS | Only the public `/v1` API is CORS-enabled; the admin API is same-origin |
| CSP | Dashboard HTML ships a strict `Content-Security-Policy` (no inline scripts) |
| Payloads | 10 MB JSON cap, path-traversal-proof static server, MIME allowlist, dotfile ban |
| Upstream secrets | Zen key and proxy credentials are masked in the API and in bridge logs |

> **Rotate anything you paste publicly.** `data/`, `.env` and `data/admin-password.txt` are gitignored;
> keys live server-side and are only shown to an authenticated admin session.

→ Operational hardening and upgrade notes: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#security)**

---

## 🩺 Troubleshooting

<details>
<summary><b>403 <code>FreeTierError</code> — "can only be used from within OpenCode"</b></summary>

The request reached the upstream without the CLI fingerprint. Check that:

- the OpenCode CLI is installed and discoverable (`BUN_BRIDGE_CLI_PATH` if non-standard);
- `/healthz` reports `bun_bridge.ready: true`;
- you did not set `UPSTREAM_INFERENCE_URL` to a non-official host (the bridge is skipped there).

</details>

<details>
<summary><b>429 <code>FreeUsageLimitError</code> — free usage limit reached</b></summary>

This is the upstream's shared daily bucket for your exit IP. Options, in order of effectiveness:

1. add a real `OPENCODE_ZEN_KEY`;
2. run locally on a residential connection;
3. configure a rotating proxy (`ROTATING_PROXY_URL`) or a verified pool.

The `Retry-After` header carries the exact upstream reset. More proxies do not help once this error
has been observed — v4 will fail fast instead of trying.

</details>

<details>
<summary><b>503 <code>bun_bridge_unavailable</code></b></summary>

The gateway cannot start the CLI's Bun runtime. Verify `npm install -g @opencode/cli@2.1.4`,
`BUN_BRIDGE_CLI_PATH`, and that the container has the CLI at the pinned version. Non-official
upstreams never use the bridge.

</details>

<details>
<summary><b>503 <code>no_egress_route</code></b></summary>

`EGRESS_MODE=proxy_only` (or `ALLOW_DIRECT_FALLBACK=false`) with no verified proxy. Either configure
proxies, wait for discovery, or set `ALLOW_DIRECT_FALLBACK=true` for local use.

</details>

<details>
<summary><b>401 / 403 on API calls</b></summary>

`401` = missing/unknown key. `403` = disabled, expired, or model not in the key's allowlist.
Keys are `O2P-…`; copy one from **Dashboard → API Keys**.

</details>

<details>
<summary><b>Dashboard keeps asking me to log in</b></summary>

Sessions live in memory: restarting the gateway invalidates them. If the password was regenerated,
read `data/admin-password.txt` (it is also the `DASHBOARD_PASS` value in `.env`).

</details>

<details>
<summary><b>Docker: “permission denied” writing data/</b></summary>

The container is non-root (uid 1000). Fix ownership once: `sudo chown -R 1000:1000 ./data`.

</details>

<details>
<summary><b>Model not found / 400</b></summary>

The gateway is in **free-only** mode by default and rejects paid models. Use `/v1/models` to see the
discovered roster, or disable free-only and provide a Zen key. The dashboard's **Models → Discover**
button refreshes the catalog immediately.

</details>

---

## 🗂️ Project layout

```text
Opencode2api/
├── server/                  # zero-dependency Node gateway
│   ├── index.js             # HTTP server, routing, static UI, readiness
│   ├── proxy.js             # inference pipeline + SSE translation (both dialects)
│   ├── identity.js          # CLI fingerprint: session ids, headers, project hash
│   ├── tools.js             # canonical CLI core tool schemas
│   ├── upstreamContext.js   # <env> gate injection
│   ├── bunBridge.js         # supervisor for the CLI's Bun runtime
│   ├── bunProxy.js          # Bun-side loopback relay (executed by Bun)
│   ├── egress.js            # route pool, proxies, CONNECT/SOCKS5, health
│   ├── proxyDiscovery.js    # source scraping + 5x verification
│   ├── upstreamQuota.js     # FreeUsageLimitError gate
│   ├── requestQueue.js      # bounded admission control
│   ├── discovery.js         # model catalog + suffix mapping
│   ├── keys.js              # O2P keys, quotas, persistence
│   ├── metrics.js           # telemetry + history
│   ├── adminRoutes.js       # dashboard API
│   ├── config.js            # env/config precedence, password policy
│   ├── notifications.js     # in-app notification centre
│   └── updater.js           # CLI version tracking
├── client/                  # React 19 + Vite dashboard
├── dist/                    # prebuilt dashboard served by server/index.js
├── docs/                    # hero art + deep documentation
├── data/                    # runtime state (gitignored): config, keys, stats, cache
├── Dockerfile · docker-compose.yml · entrypoint.sh
└── package.json
```

Runtime state lives in `data/`: `config.json`, `keys.json`, `models.json`, `stats.json`,
`notifications.json`, `admin-password.txt` — all `0600`, all gitignored.

---

## 🗺️ Roadmap

| Version | Focus |
| :--- | :--- |
| **4.0** ✅ | Streaming correctness, quota-aware failover, enforced `proxy_only`, hardened defaults, docs + release automation |
| 4.1 | Contract-test suite + CI, strict type-checking (`checkJs`), reproducible fixture replays |
| 4.2 | SQLite state with migrations, hashed API keys (prefix lookup), audit log |
| 4.3 | Prometheus `/metrics`, request-scoped logs, per-route health panel in the dashboard |
| 4.4 | Prompt-cache-aware session reuse, per-key budget alerts, dashboard deep links |

Ideas are tracked as issues — open one if a reliability case is missing.

---

## 📚 Docs

| Doc | Contents |
| :--- | :--- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Module map, request lifecycle, gate invariants, egress/quota/bridge internals, security notes |
| [docs/API.md](docs/API.md) | Endpoints, request/response schemas, OpenAI + Anthropic SSE sequences, error codes |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | Every environment variable, precedence, tuning playbooks |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Symptom → cause → fix, readiness checks, log interpretation |

---

## 📄 License

MIT — see [LICENSE](LICENSE).

<div align="center">

**[⬆ back to top](#)**

<sub>Built for protocol research. Free tier belongs to OpenCode; this project only translates.</sub>

</div>
