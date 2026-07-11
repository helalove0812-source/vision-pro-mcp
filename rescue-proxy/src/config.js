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

export const config = {
  port: parseInt(pick('PORT') || '8787', 10),
  host: pick('HOST') || '127.0.0.1',
  upstreamUrl:
    pick('UPSTREAM_URL') ||
    // Auto-derive: if user is currently using the proxy itself, we look at
    // ANTHROPIC_BASE_URL minus the proxy host. Since this proxy IS the
    // base URL when running, we default to the real Anthropic endpoint.
    'https://api.anthropic.com',
  doubao: {
    apiKey: pick('VISIONPRO_API_KEY'),
    baseUrl: pick('VISIONPRO_BASE_URL') || 'https://ark.cn-beijing.volces.com/api/coding/v3',
    model: pick('VISIONPRO_MODEL') || 'doubao-seed-2.0-pro',
  },
  timeouts: {
    doubaoMs: parseInt(pick('DOUBAO_TIMEOUT_MS') || '30000', 10),
  },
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
