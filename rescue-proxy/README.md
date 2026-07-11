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

`start.sh` launches in the background, writes pid to `/tmp/visionpro-proxy.pid`, logs to `proxy.log`. Re-running it kills the previous instance.

## Configuration

**`.env`** (or shell env, or `~/.visionpro/config.json`):

| Key | Default | Notes |
|---|---|---|
| `PORT` | `8787` | proxy listen port |
| `HOST` | `127.0.0.1` | only bind localhost (security) |
| `UPSTREAM_URL` | `https://api.anthropic.com` | the real API; set this to your router (e.g. glm-5.2 cloud) |
| `VISIONPRO_API_KEY` | (none) | Doubao/Ark key — required for rescue |
| `VISIONPRO_BASE_URL` | `https://ark.cn-beijing.volces.com/api/coding/v3` | any OpenAI-compatible vision endpoint |
| `VISIONPRO_MODEL` | `doubao-seed-2.0-pro` | e.g. `qwen-vl-plus`, `gpt-4o-mini` |
| `DOUBAO_TIMEOUT_MS` | `30000` | per-image timeout |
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
- SSE streaming responses (image-rescue only kicks in for non-stream 400; SSE errors pass through unchanged)

## What it does NOT do

- It does not modify the request if upstream returns success (zero overhead on the happy path)
- It does not rescue SSE-stream 400 errors (out of scope; the 400-image case is always non-stream because Anthropic validates images upfront)
- It does not edit prompt content — only image blocks are replaced
- It does not auto-fall-back if Doubao is down. The rescue path will replace images with `[图片描述失败: ...]` placeholders and the main model will know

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
