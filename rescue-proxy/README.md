# visionpro-proxy

**Anthropic-compatible reverse proxy that auto-rescues 400 errors when the main model doesn't support image input.** Built for Claude Code users who run non-multimodal main models (GLM-4.5/5.2, DeepSeek, Qwen, etc) and hit the dreaded `this model does not support image input` API error.

When the upstream returns a 400 indicating image-unsupported, the proxy scans the request body, asks Doubao (or any OpenAI-compatible vision model) to describe each image, replaces the image blocks with text descriptions, and re-sends. The session is rescued — Claude Code can keep typing.

## Why

You have a CLAUDE.md rule that says: "any image must go through visionpro's `describe_image`." But there are channels the hooks can't intercept — `ctrl+v` paste, image URLs in WebFetch responses, base64 data URIs in Bash output, subagent narration. When an image leaks to the API layer, GLM-5.2 returns `400 this model does not support image input`. The session is poisoned: every subsequent turn re-sends the conversation history (which still contains the image) and gets 400 again. **Restart doesn't help** because the same poisoned history is in the cache.

This proxy sits between Claude Code and the API. The hooks are **preventive**; this proxy is the **rescue** layer.

## Architecture

```
Claude Code  --POST /v1/messages-->  visionpro-proxy  --POST /v1/messages-->  upstream (glm-5.2)
                                          |
                                          |  on 400 "image unsupported" + body has images:
                                          |    1. for each image block, ask doubao describe_image
                                          |    2. replace {type:image,source:{data:..}} with {type:text,text:..}
                                          |    3. re-send -- now body is image-free, upstream returns 200
                                          v
                                  vision model (Doubao Ark)
```

## Install

```bash
git clone https://github.com/helalove0812-source/visionpro-proxy.git
cd visionpro-proxy
npm install
cp .env.example .env  # edit VISIONPRO_API_KEY
./start.sh
```

`start.sh` launches in the background **supervised** (auto-restarts if the node process crashes), writes the supervisor pid to `/tmp/visionpro-proxy.pid`, logs to `proxy.log`. Re-running it kills the previous instance + its child. Set `SUPERVISE=0` for the old one-shot behaviour.

> **Proxy down = Claude Code down.** Because Claude Code points `ANTHROPIC_BASE_URL` at this proxy, if the proxy isn't listening every request fails with a connection error. The supervised `start.sh` makes a crash self-heal; for production-like uptime run it under launchd/pm2/systemd so it also starts on boot.

## Configuration

**`.env`** (or shell env, or `~/.visionpro/config.json`):

| Key | Default | Notes |
|---|---|---|
| `PORT` | `8787` | proxy listen port |
| `HOST` | `127.0.0.1` | only bind localhost (security) |
| `UPSTREAM_URL` | auto, then `https://api.anthropic.com` | where to forward `/v1/*`. **Auto-detected from `ANTHROPIC_BASE_URL`** if it points somewhere other than the proxy itself; set explicitly to override (e.g. `http://127.0.0.1:11434` for local Ollama, or your GLM router). A path prefix is preserved. |
| `VISIONPRO_API_KEY` | (none) | Doubao/Ark key — required for rescue |
| `VISIONPRO_BASE_URL` | `https://ark.cn-beijing.volces.com/api/coding/v3` | any OpenAI-compatible vision endpoint |
| `VISIONPRO_MODEL` | `doubao-seed-2.0-pro` | e.g. `qwen-vl-plus`, `gpt-4o-mini` |
| `DOUBAO_TIMEOUT_MS` | `30000` | per-image vision call timeout |
| `UPSTREAM_TIMEOUT_MS` | `180000` | idle timeout on the upstream connection — reset on every chunk, so long streams are never cut, only a stalled connection aborts. `0` disables. |
| `BODY_LIMIT_MB` | `200` | max request body the proxy accepts (multi-page PDFs are big) |
| `REQUIRE_UPSTREAM_UP` | `false` | if `true`, refuse to start when the upstream is unreachable (fail fast) |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |

If you've already configured the [visionpro MCP server](https://github.com/helalove0812-source/vision-pro-mcp), the proxy reuses the same `~/.visionpro/config.json` — no extra setup needed.

## Point Claude Code at the proxy

Add to `~/.bashrc` (or `~/.zshrc`):

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
```

Then `source ~/.bashrc` and start `claude` as usual. All API traffic now flows through the proxy.

To verify: `curl -s http://127.0.0.1:8787/health` returns `{"ok":true}`.

## What gets preserved on rescue

- All Anthropic-specific headers (`anthropic-beta`, `anthropic-version`, `x-api-key`, `Authorization`, `x-stainless-*`, `x-app`, `x-claude-code-session-id`)
- `cache_control` on each replaced block — your prompt cache hit rate is preserved
- `system` field (if any) and all `messages[].content[]` order
- Non-image content blocks untouched
- SSE streaming: normal streams pass through chunk-by-chunk; if the first SSE event is an `event: error` image-unsupported chunk, the proxy rescues (describes images, re-sends) instead of passing the error through

## What it does NOT do

- It does not modify the request if upstream returns success (zero overhead on the happy path)
- It does not edit prompt content — only image blocks are replaced
- It does not auto-fall-back if Doubao is down. The rescue path will replace images with `[图片描述失败: ...]` placeholders and the main model will know
- It does not (yet) auto-clean poisoned transcripts. Each turn re-sends history, so an image in history re-triggers rescue every turn until the history is cleaned — use the offline `repair/` tool for that, or run with `REQUIRE_UPSTREAM_UP` + a supervisor for resilience. (An in-proxy auto-repair using the `x-claude-code-session-id` header is feasible but not enabled by default.)

## Testing

```bash
# Unit tests (no network)
node test/transform.test.mjs

# E2E test (spins up fake upstream + fake doubao, 4 scenarios)
python3 /tmp/e2e_proxy_test.py   # see repo for the script
```

Unit tests cover: find-image-blocks, error-pattern matching, single image in user msg, image in tool_result, cache_control preservation, graceful failure, no-op on image-free body.

## Compatibility

Tested with: GLM-5.2 (via cloud router), Claude Code 2.1.205, Node 22.11. Any non-multimodal model that returns the standard Anthropic `400 + "does not support image input"` error works without changes.

## License

MIT.
