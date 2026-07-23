// src/config.js -- env + ~/.visionpro/config.json loading
//
// Vision API keys live in process.env or in ~/.visionpro/config.json (the
// same file the visionpro MCP server reads). We re-use that location so a
// user only has to configure the vision backend once for both the MCP
// server (preventive layer) and this proxy (rescue layer).

import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function readDotenv(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[m[1]] = v;
  }
  return out;
}

function readVisionproConfig() {
  const path = join(homedir(), '.visionpro', 'config.json');
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
}

const dotenv = readDotenv(join(process.cwd(), '.env'));
const vpConfig = readVisionproConfig();

function pick(...keys) {
  for (const k of keys) {
    if (process.env[k]) return process.env[k];
    if (dotenv[k]) return dotenv[k];
  }
  // Fall back to visionpro config.json (camelCase + nested)
  for (const k of keys) {
    const camel = k.toLowerCase().replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    if (vpConfig[camel]) return vpConfig[camel];
    if (vpConfig[k.toLowerCase()]) return vpConfig[k.toLowerCase()];
  }
  return undefined;
}

// Resolve the host/port first so upstream auto-detect can guard against
// pointing at itself (which would make the proxy loop into itself).
const port = parseInt(pick('PORT') || '8787', 10);
const host = pick('HOST') || '127.0.0.1';

// Auto-detect the real upstream from ANTHROPIC_BASE_URL. This is what makes
// the proxy work out-of-the-box for a fresh downloader: Claude Code points at
// the proxy via ANTHROPIC_BASE_URL, but the *original* value the user had
// (before wrapping it) often still lives in their shell / launch env. If we
// can see it and it isn't us, forward there. Returns null when not usable.
function detectUpstreamFromEnv(selfHost, selfPort) {
  const abu = process.env.ANTHROPIC_BASE_URL;
  if (!abu) return null;
  let u;
  try {
    u = new URL(abu);
  } catch {
    return null;
  }
  // Guard self-loop: if ANTHROPIC_BASE_URL points at this very proxy, using it
  // as upstream would make us call ourselves forever. Skip it.
  const sameHost = u.hostname === selfHost || u.hostname === 'localhost';
  const samePort = Number(u.port || (u.protocol === 'https:' ? 443 : 80)) === selfPort;
  if (sameHost && samePort) return null;
  // Preserve any path prefix (e.g. https://gw.example.com/api/anthropic) so
  // the appended /v1/messages lands correctly. Strip trailing slash.
  return (u.origin + u.pathname).replace(/\/+$/, '');
}

const explicitUpstream = pick('UPSTREAM_URL');
const detectedUpstream = detectUpstreamFromEnv(host, port);
const DEFAULT_UPSTREAM = 'https://api.anthropic.com';
// Precedence: explicit UPSTREAM_URL (env/.env/config.json) > auto-detect from
// ANTHROPIC_BASE_URL > Anthropic default.
const upstreamUrl = (explicitUpstream && explicitUpstream.replace(/\/+$/, '')) || detectedUpstream || DEFAULT_UPSTREAM;
const upstreamSource = explicitUpstream ? 'explicit (UPSTREAM_URL)' : detectedUpstream ? 'auto (ANTHROPIC_BASE_URL)' : 'default (api.anthropic.com)';

export const config = {
  port,
  host,
  upstreamUrl,
  upstreamSource,
  doubao: {
    apiKey: pick('VISIONPRO_API_KEY'),
    baseUrl: pick('VISIONPRO_BASE_URL') || 'https://ark.cn-beijing.volces.com/api/coding/v3',
    model: pick('VISIONPRO_MODEL') || 'doubao-seed-2.0-pro',
  },
  timeouts: {
    doubaoMs: parseInt(pick('DOUBAO_TIMEOUT_MS') || '30000', 10),
    // Idle timeout for the upstream connection: reset on every chunk received,
    // so a long but steadily-streaming response is never cut, while a stalled
    // connection aborts after this many ms of total silence. NOT a total-time
    // cap. Set 0 to disable.
    upstreamMs: parseInt(pick('UPSTREAM_TIMEOUT_MS') || '180000', 10),
  },
  bodyLimitMb: parseInt(pick('BODY_LIMIT_MB') || '200', 10),
  // On startup, probe the upstream with a tiny request and refuse to listen if
  // it's unreachable. Safe default off (just warn) so a momentary upstream
  // hiccup doesn't lock you out of starting the proxy at all.
  requireUpstreamUp: String(pick('REQUIRE_UPSTREAM_UP') || 'false').toLowerCase() === 'true',
  maxImageBytes: parseInt(pick('MAX_IMAGE_BYTES') || '10485760', 10),
  logLevel: pick('LOG_LEVEL') || 'info',
};

export function log(level, ...args) {
  const order = { debug: 0, info: 1, warn: 2, error: 3 };
  if (order[level] >= order[config.logLevel]) {
    const ts = new Date().toISOString();
    console[level === 'debug' ? 'log' : level](`[${ts}] [${level}]`, ...args);
  }
}
