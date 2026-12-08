# Configuration

OpenCode2API is configured by environment variables, a local `.env`, and the dashboard. This page is
the complete reference.

## Contents

- [Precedence](#precedence)
- [Environment variables](#environment-variables)
- [Config-file-only settings](#config-file-only-settings)
- [Dashboard settings](#dashboard-settings)
- [Passwords and keys](#passwords-and-keys)
- [Tuning playbooks](#tuning-playbooks)
- [Docker notes](#docker-notes)

---

## Precedence

```text
shell env  >  .env  >  data/config.json  >  DEFAULT_CONFIG
```

- A variable exported by the shell or container **always** wins, including over a stale `.env`.
- `.env` is read at boot and on login (used for `DASHBOARD_PASS` refreshes); values from `.env` do not
  override shell variables.
- Dashboard changes are persisted to `data/config.json` and take effect immediately (listeners reload
  discovery/egress).
- `O2P_CONFIG_READONLY=1` disables persistence (used by `npm run check:proxies`).

## Environment variables

### Core

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `PORT` | `8080` | HTTP port |
| `DASHBOARD_USER` | `admin` | Dashboard username |
| `DASHBOARD_PASS` | *generated* | 12+ chars, default-like values rejected |
| `OPENCODE_ZEN_KEY` | — | Real Zen key → authenticated upstream (no IP quota) |
| `OPENCODE_API_KEY` | — | Alias accepted by the header builder |
| `UPSTREAM_INFERENCE_URL` | OpenCode official | Compatible mirror / test upstream (skips the Bun bridge) |
| `INITIAL_KEY` / `MASTER_KEY` | *generated* | Fixed master API key on first boot |
| `TRUST_PROXY` | `false` | Use `X-Forwarded-For` for login throttling (only behind a trusted proxy) |

### Egress

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `EGRESS_MODE` | `auto` | `auto` (proxies, then direct) · `proxy_only` (never direct) · `direct` |
| `ALLOW_DIRECT_FALLBACK` | `true` | Master switch for direct egress; `false` = fail closed |
| `PROXIES` | — | Comma-separated `http://user:pass@host:port`, `host:port:user:pass`, `socks5://…` |
| `ROTATING_PROXY_ENABLED` | `false` | Route everything through one backconnect gateway |
| `ROTATING_PROXY_URL` | — | `http://user:pass@host:port` |
| `ROTATING_PROXY_SESSION_MODE` | `auto` | `auto` · `session_suffix` · `disabled` |
| `AUTO_PROXY_DISCOVERY` | `true` | Discover + verify public HTTP/HTTPS proxies |
| `AUTO_PROXY_TARGET` | `100` | Desired verified pool size |
| `MAX_AUTO_POOL` | `100` | Discovered-route cap |
| `MAX_PROXY_POOL` | `150` | Combined cap (manual + automatic) |
| `PROXY_CHECK_INTERVAL_MINUTES` | `30` | 5× health sweep interval (max 1440) |
| `PROXY_AUTO_PRUNE_DEAD` | `true` | Drop routes that fail two sweeps |
| `PROXY_SCREEN_CONCURRENCY` | `32` | Concurrent 3 s screening probes |
| `PROXY_VERIFY_CONCURRENCY` | `24` | Concurrent 5× verification probes |

> SOCKS5 works for the proxied-`https` path but **not** through the Bun bridge (Bun's fetch supports
> HTTP/HTTPS proxies only). With the official upstream, use HTTP/HTTPS proxies or direct.

### Reliability

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `REQUEST_TIMEOUT_MS` | `30000` | Per-attempt connect/headers timeout (min 5000) |
| `REQUEST_DEADLINE_MS` | `90000` | End-to-end budget (never below `REQUEST_TIMEOUT_MS`) |
| `MAX_RETRIES` | `2` | Additional attempts (hard cap 3) |
| `PROXY_QUOTA_FAILOVERS` | `20` | Route hops on upstream quota (hard cap 20) |
| `SMART_FALLBACK` | `false` | Allow cross-model failover under quota pressure |
| `QUEUE_MAX_CONCURRENT` | `8` | Global in-flight upstream requests |
| `QUEUE_MAX_PER_KEY` | `4` | Per-key in-flight limit |
| `QUEUE_MAX_SIZE` | `100` | Waiters before immediate 429 |
| `QUEUE_WAIT_MS` | `15000` | Max time in the admission queue |

### Bun bridge

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `BUN_BRIDGE_ENABLED` | `true` | Disable only for non-official upstreams |
| `BUN_BRIDGE_CLI_PATH` | auto-detected | Path to the OpenCode CLI binary |
| `BUN_BRIDGE_START_TIMEOUT_MS` | `15000` | Spawn→healthy budget (2–60 s) |
| `BUN_BRIDGE_READY_WAIT_MS` | `12000` | How long a request waits for the bridge (0–60 s) |

## Config-file-only settings

Edited through the dashboard (persisted in `data/config.json`); not read from env.

| Key | Default | Meaning |
| :--- | :--- | :--- |
| `client_version` | `2.1.4` | CLI version used in the fingerprint; auto-updated from npm |
| `auto_update_cli` | `true` | Track new CLI releases and hot-swap the fingerprint |
| `discovery_interval_seconds` | `600` | Model catalog refresh |
| `free_only` | `true` | Reject paid models entirely |
| `global_rpm_limit` / `global_tpm_limit` | `0` | Gateway-wide caps (`0` = unlimited) |
| `rotating_proxy_timeout_ms` | `5000` | Attempt timeout for rotating routes |
| `proxy_attempt_timeout_ms` | `5000` | Attempt timeout for pool proxies |
| `proxy_transport_failovers` | `10` | Route hops on tunnel failures (cap 15) |
| `upstream_models_url` | OpenCode Zen models | Catalog endpoint |
| `upstream_metadata_url` | `models.opencode.ai/api.json` | Capability/pricing metadata |

## Dashboard settings

| Section | Controls |
| :--- | :--- |
| Admin credentials | username, password (policy enforced server-side) |
| CLI fingerprint | current version, "Check for update" |
| Egress | mode, manual proxies, rotating gateway (test + save), auto discovery, recheck/prune/scrape |
| Discovery | refresh interval, free-only toggle |
| Reliability | max retries, quota failovers, check interval |
| Rate limits | global RPM / TPM |
| Upstream | Zen key (masked; enter a new value to replace, empty to clear) |

## Passwords and keys

**Password policy** — enforced in code, not docs: 12+ characters, not a known default
(`admin123`, `password`, …), not equal to the username. A weak **persisted** value (`.env` or
`config.json`) is replaced on boot with a random 24-character value written to
`data/admin-password.txt` and synced back into `.env`. A weak value in the real shell/container
environment is only warned about (your explicit override).

**API keys** — `O2P-` prefix, generated with 16 random bytes; the master key is created on first boot
(`O2P-` + 20 bytes). Each key can carry `rpm_limit`, `tpm_limit`, `total_tokens_budget`,
`allowed_models`, `expires_at`, and `enabled`. Limits are sliding 60-second windows; the token budget
is cumulative. Store `data/keys.json` like a secret (`0600`).

## Tuning playbooks

<details>
<summary><b>Local / residential — maximum free quota</b></summary>

```dotenv
EGRESS_MODE=direct
ALLOW_DIRECT_FALLBACK=true
AUTO_PROXY_DISCOVERY=false
```
</details>

<details>
<summary><b>VPS + rotating residential proxy</b></summary>

```dotenv
EGRESS_MODE=proxy_only
ALLOW_DIRECT_FALLBACK=false
ROTATING_PROXY_ENABLED=true
ROTATING_PROXY_URL=http://user:pass@gateway:port
AUTO_PROXY_DISCOVERY=false
PROXY_QUOTA_FAILOVERS=20
```
</details>

<details>
<summary><b>VPS + Zen key — no IP quota</b></summary>

```dotenv
OPENCODE_ZEN_KEY=your_key
EGRESS_MODE=direct
AUTO_PROXY_DISCOVERY=false
SMART_FALLBACK=false
```
</details>

<details>
<summary><b>High concurrency</b></summary>

```dotenv
QUEUE_MAX_CONCURRENT=16
QUEUE_MAX_PER_KEY=8
QUEUE_MAX_SIZE=200
REQUEST_DEADLINE_MS=120000
```
Watch `/readyz` and the dashboard success rate; raise limits only while upstream latency stays flat.
</details>

<details>
<summary><b>Custom upstream (self-hosted compatible mirror)</b></summary>

```dotenv
UPSTREAM_INFERENCE_URL=http://10.0.0.5:8000/v1/chat/completions
BUN_BRIDGE_ENABLED=false
EGRESS_MODE=direct
```
Plaintext upstreams are only reachable through the direct route by design.
</details>

## Docker notes

- Container user is **uid 1000** (`node`). `./data` must be writable by it:
  `sudo chown -R 1000:1000 ./data`.
- Ports publish on `127.0.0.1` by default; set `BIND_ADDR=0.0.0.0` only behind TLS.
- `pull_policy: build` makes `docker compose up` use this checkout instead of a remote `:latest`.
- Healthcheck hits `/healthz` (liveness). Gate traffic with `/readyz` at your reverse proxy.
