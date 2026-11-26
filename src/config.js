import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const result = {};
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

/**
 * Tailscale IPv4 addresses belong to CGNAT range 100.64.0.0/10 (100.64.x.x - 100.127.x.x).
 */
export function detectTailscaleIps() {
  const ifaces = os.networkInterfaces();
  const ips = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const parts = addr.address.split('.').map(Number);
      if (parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
        ips.push({ interface: name, address: addr.address });
      }
    }
  }
  return ips;
}

export function loadConfig() {
  const fileEnv = parseEnvFile(path.join(PROJECT_ROOT, '.env'));
  const get = (key, fallback = '') => {
    const val = process.env[key] ?? fileEnv[key];
    return val !== undefined && val !== '' ? val : fallback;
  };

  const defaultPort = process.platform === 'win32' ? 8788 : 8787;
  const defaultMachine = process.platform === 'win32' ? 'my-win' : 'my-mac';

  const tailscaleIps = detectTailscaleIps();
  const rawHost = get('HOST', 'auto');
  let host = rawHost;
  let hostNotice = null;

  if (rawHost === 'auto') {
    if (tailscaleIps.length > 0) {
      host = tailscaleIps[0].address;
    } else {
      host = '127.0.0.1';
      hostNotice =
        'No active Tailscale IPv4 (100.64.0.0/10) detected; falling back to 127.0.0.1. Start Tailscale and restart this server for remote access.';
    }
  }

  const port = Number(get('PORT', String(defaultPort)));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${port}`);
  }

  const token = get('MCP_TOKEN', '');
  if (!token || token === 'change-me-to-a-strong-random-token') {
    throw new Error(
      'MCP_TOKEN is not set (or still uses the example placeholder). Set a strong random MCP_TOKEN in .env or environment variables.'
    );
  }

  const rawRoots = get('ALLOWED_ROOTS', '');
  const allowedRoots = rawRoots
    ? rawRoots
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((p) => expandHome(p))
        .map((p) => path.resolve(p))
    : [];

  return {
    host,
    rawHost,
    hostNotice,
    port,
    token,
    machineName: get('MACHINE_NAME', defaultMachine),
    allowedRoots,
    commandTimeoutMs: Math.max(1000, Number(get('COMMAND_TIMEOUT_MS', '60000')) || 60000),
    maxOutputChars: Math.max(2000, Number(get('MAX_OUTPUT_CHARS', '40000')) || 40000),
    enableDesktopTools: get('ENABLE_DESKTOP_TOOLS', 'true').toLowerCase() !== 'false',
    screenshotMaxWidth: Math.max(320, Number(get('SCREENSHOT_MAX_WIDTH', '1440')) || 1440),
    tailscaleIps,
  };
}

export function expandHome(inputPath) {
  if (!inputPath) return inputPath;
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function resolveSafePath(inputPath, allowedRoots) {
  const expanded = expandHome(inputPath);
  const resolved = path.resolve(expanded);
  if (!allowedRoots || allowedRoots.length === 0) {
    return resolved;
  }

  const normalizedTarget = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const ok = allowedRoots.some((root) => {
    const normalizedRoot = process.platform === 'win32' ? root.toLowerCase() : root;
    const rel = path.relative(normalizedRoot, normalizedTarget);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });

  if (!ok) {
    throw new Error(
      `Access denied: "${resolved}" is outside ALLOWED_ROOTS (${allowedRoots.join(', ')})`
    );
  }
  return resolved;
}
