# Troubleshooting

Symptom-first guide. Start with the three checks below; they separate "process is broken" from
"upstream is unavailable".

## 30-second triage

```bash
# 1. Is the process alive?
curl -s http://127.0.0.1:8080/healthz

# 2. Is it able to serve traffic? (routes + models + bridge)
curl -s http://127.0.0.1:8080/readyz

# 3. Does a real request work?
curl -N http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer O2P-your-api-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"big-pickle","stream":true,"messages":[{"role":"user","content":"hi"}]}'
```

| Result | Go to |
| :--- | :--- |
| `/healthz` fails | [Process won't start](#process-wont-start) |
| `/readyz` 503 with `models_count: 0` | [Model discovery](#model-discovery) |
| `/readyz` 503 with no `ready_routes` | [Egress](#egress) |
| `/readyz` 503 with `bun_bridge.ready: false` | [Bun bridge](#bun-bridge) |
| Ready, but requests fail | [Upstream errors](#upstream-errors) |
| Requests slow | [Performance](#performance) |

---

## Process won't start

| Check | Fix |
| :--- | :--- |
| Port already in use (`EADDRINUSE`) | Change `PORT` or stop the other process |
| `data/` not writable | Container runs as uid 1000: `sudo chown -R 1000:1000 ./data` |
| Config crash loop | Inspect `data/config.json`; a corrupt file is recovered automatically, but check the log line `[Config] Error loading config` |
| Password regenerated on every boot | A weak `DASHBOARD_PASS` in `.env` is replaced and rewritten; read `data/admin-password.txt` |

Useful log lines: `[HTTP]`, `[Config]`, `[Process]`.

## Model discovery

- `[Discovery] Model discovery failed: …` → upstream catalog unreachable. The cached
  `data/models.json` is still served, so the gateway can keep working; retry from
  **Models → Discover** or wait for the interval.
- Empty roster and no cache → the built-in fallback roster is used (9 verified free models).
- A specific model 404s → the id may be paid-only in `free_only` mode, or the upstream removed it.
  `GET /v1/models` is authoritative.

## Egress

```bash
npm run check:proxies        # read-only pool diagnostic
curl -s http://127.0.0.1:8080/readyz | jq '.egress'
```

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `no_egress_route` 503 | `proxy_only` / `ALLOW_DIRECT_FALLBACK=false` with no verified route | Configure proxies, wait for discovery, or allow direct |
| Pool always empty | Discovery disabled, sources unreachable, or every candidate failed 5× | Settings → enable discovery → **Scrape now** |
| Routes verify then die | Public proxies are volatile | Use a rotating provider or a Zen key |
| Everything 429 on a VPS | Datacenter IP already burned the shared bucket | Rotating proxy or Zen key — more public proxies will not help |

> `proxy_only` is enforced in v4: no code path may fall back to the host's own IP.

## Bun bridge

The free tier needs the OpenCode CLI's embedded Bun runtime.

```bash
curl -s http://127.0.0.1:8080/healthz | jq '.bun_bridge'
npm ls -g @opencode/cli            # or: which opencode
```

| State | Meaning |
| :--- | :--- |
| `required: false` | Non-official upstream — bridge not used |
| `state: "ready"` | Healthy; requests can proceed |
| `state: "unavailable"` / `error` | CLI missing, spawn failed, or restarts exhausted — read `last_error` |

Fixes: install `@opencode/cli@2.1.4`, set `BUN_BRIDGE_CLI_PATH`, check that the container has the CLI
in the image, or disable the bridge for a custom upstream (`BUN_BRIDGE_ENABLED=false`).

## Upstream errors

| Status / body | Meaning | Action |
| :--- | :--- | :--- |
| `403 FreeTierError` | Fingerprint rejected | Bridge not used/ready, or a stale `client_version` |
| `429 FreeUsageLimitError` | Shared anonymous bucket exhausted | Zen key, residential IP, or rotating proxy; respect `Retry-After` |
| `403 RegionError` | Model unavailable in the exit country | Change egress region (US-targeted proxies) |
| `429 queue_full` | Gateway admission limit | Raise `QUEUE_MAX_*` or reduce client concurrency |
| `502 upstream_unavailable` | All routes failed after retries | Check `/readyz`, then logs for route-level reasons |
| `504 upstream_timeout` | Deadline hit before headers | Raise `REQUEST_TIMEOUT_MS`/`REQUEST_DEADLINE_MS` (proxy routes use a 5 s connect cap) |
| `401 authentication_error` | Unknown key | Copy a fresh `O2P-` key from the dashboard |
| `403` with model message | Model not in the key's allowlist | Edit the key allowlist |
| `400` "not an OpenCode Free Tier model" | `free_only` is on | Use a free model or disable free-only + add a Zen key |

The `Retry-After` header on 429 is the **upstream's** reset and is intentionally passed through
unchanged.

## Dashboard

| Symptom | Fix |
| :--- | :--- |
| Login rejected | Password from `data/admin-password.txt` (or `DASHBOARD_PASS`); weak values are rotated on boot |
| Logged out after restart | Sessions are in-memory by design (24 h TTL) |
| Settings revert | Shell/container env overrides beat the dashboard; remove the env var to edit in UI |
| Blank page | `dist/` missing → `npm run build`; check the browser console for a CSP violation |
| Toasts everywhere | Notifications are capped at 100; **Clear all** |
| Stats reset | `data/stats.json` is gitignored runtime state; deleting it starts fresh counters |

## Performance

| Symptom | Likely cause | Fix |
| :--- | :--- | :--- |
| Slow first token | Proxy verification / route hunting | Use a known-good rotating proxy; lower `MAX_PROXY_POOL` |
| Streams stop at ~90 s | Deadline before headers (should not happen mid-stream in v4) | Confirm you are on v4; check for `upstream_stream_error` |
| High latency on all requests | Exit IP far from upstream | Prefer nearby proxies; direct/local is fastest |
| Throughput caps at 8 | Admission control | Raise `QUEUE_MAX_CONCURRENT` gradually |
| 429 storms | Quota, not capacity | Read `Retry-After`; do not retry blindly |

## Verifying streaming end-to-end

```bash
curl -N -s http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer O2P-…" -H "Content-Type: application/json" \
  -d '{"model":"big-pickle","stream":true,"messages":[{"role":"user","content":"count to 3"}]}' \
  | head -n 12
```

Expected: `data: {...}` lines followed by `data: [DONE]`. For Anthropic, `event: message_start`
… `event: message_stop`.

## Resetting state

```bash
# counters only
rm data/stats.json data/notifications.json      # recreated on next boot

# full reset (DESTROYS config, keys, cached models, password)
# stop the gateway first
rm -rf data && mkdir data && touch data/.gitkeep
```

A fresh `data/` regenerates a master API key and an admin password on next boot — copy both from the
dashboard / `data/admin-password.txt`.
