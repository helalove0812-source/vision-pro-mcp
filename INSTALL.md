# Quick start: use with non-multimodal Claude Code models (GLM-4.5/5.2, DeepSeek, Qwen, ...)

This MCP server is **required** if your main Claude Code model is text-only.
Text-only models cannot look at images natively, so we route every image
through a separate vision model and feed the description back as text.

## 1. Install

```bash
git clone https://github.com/helalove0812-source/vision-pro-mcp.git
cd vision-pro-mcp
npm install
```

## 2. Configure the vision backend

Set environment variables (or write `~/.visionpro/config.json`):

```bash
# Volcano Ark (Doubao) -- cheapest, fastest, good Chinese OCR
export VISIONPRO_BASE_URL="https://ark.cn-beijing.volces.com/api/coding/v3"
export VISIONPRO_API_KEY="<your-ark-key>"
export VISIONPRO_MODEL="doubao-seed-2.0-pro"

# OR: Qwen-VL via DashScope
# export VISIONPRO_BASE_URL="https://dashscope.aliyuncs.com/compatible-mode/v1"
# export VISIONPRO_API_KEY="<your-dashscope-key>"
# export VISIONPRO_MODEL="qwen-vl-plus"

# OR: any OpenAI-compatible vision endpoint
# export VISIONPRO_BASE_URL="https://api.openai.com/v1"
# export VISIONPRO_API_KEY="<your-openai-key>"
# export VISIONPRO_MODEL="gpt-4o-mini"
```

## 3. Register with Claude Code

Add to `~/.claude.json`:

```json
{
  "mcpServers": {
    "visionpro": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/vision-pro-mcp/src/index.js"],
      "env": {
        "VISIONPRO_API_KEY": "<your-key>",
        "VISIONPRO_BASE_URL": "https://ark.cn-beijing.volces.com/api/coding/v3",
        "VISIONPRO_MODEL": "doubao-seed-2.0-pro"
      }
    }
  }
}
```

Or install globally and reference the bin:

```bash
npm install -g .
# then command = "visionpro"
```

## 4. Restart Claude Code

The tool `mcp__visionpro__describe_image` will be available. From any prompt
that references an image, Claude will call it (if you don't have native
multimodal) and use the description in its answer.

## Why this matters

Without a vision MCP, asking a non-multimodal model to "look at" a screenshot,
PDF page, or chart returns either nothing or an API error. This server:

- Accepts local paths, URLs, and base64 data URIs.
- Returns structured plain-text descriptions (no image tokens in your context).
- Caches results by content hash (env `VISIONPRO_CACHE=false` to disable).
- Streams nothing -- the call is a single round-trip per image.

## License

MIT. See LICENSE.
