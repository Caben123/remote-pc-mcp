import crypto from 'node:crypto';
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { loadConfig } from './config.js';
import { registerDesktopTools } from './tools/desktop.js';
import { registerFilesystemTools } from './tools/filesystem.js';
import { registerShellTools } from './tools/shell.js';
import { registerSystemTools } from './tools/system.js';

const SERVER_VERSION = '1.0.0';

function createMcpServer(config) {
  const server = new McpServer({
    name: `remote-pc-mcp-${config.machineName}`,
    version: SERVER_VERSION,
  });

  registerSystemTools(server, config);
  registerShellTools(server, config);
  registerFilesystemTools(server, config);
  registerDesktopTools(server, config);

  return server;
}

function isAuthorized(req, expectedToken) {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string') return false;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const provided = Buffer.from(match[1].trim(), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

async function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON request body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

const config = loadConfig();

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/health' && req.method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      machineName: config.machineName,
      platform: process.platform,
      version: SERVER_VERSION,
      desktopToolsEnabled: config.enableDesktopTools,
    });
    return;
  }

  if (url.pathname !== '/mcp') {
    sendJson(res, 404, { error: 'Not found. Use /mcp for MCP requests or /health for health checks.' });
    return;
  }

  if (!isAuthorized(req, config.token)) {
    sendJson(res, 401, { error: 'Unauthorized: missing or invalid Bearer token.' });
    return;
  }

  if (req.method === 'POST') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32700, message: err.message },
        id: null,
      });
      return;
    }

    const mcpServer = createMcpServer(config);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on('close', () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      console.error('[remote-pc-mcp] Request error:', err);
      sendJson(res, 500, {
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
    return;
  }

  if (req.method === 'GET' || req.method === 'DELETE') {
    sendJson(res, 405, {
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed in stateless Streamable HTTP mode.' },
      id: null,
    });
    return;
  }

  sendJson(res, 405, { error: 'Method not allowed' });
});

httpServer.listen(config.port, config.host, () => {
  console.log(`[remote-pc-mcp] Listening on http://${config.host}:${config.port}/mcp`);
  console.log(
    `[remote-pc-mcp] machine=${config.machineName} platform=${process.platform} desktopTools=${config.enableDesktopTools}`
  );
  if (config.hostNotice) {
    console.warn(`[remote-pc-mcp] WARNING: ${config.hostNotice}`);
  }
});

const shutdown = () => {
  console.log('\n[remote-pc-mcp] Shutting down...');
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
