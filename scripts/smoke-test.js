import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const token = crypto.randomBytes(16).toString('hex');
const port = 18787;

const child = spawn(process.execPath, [path.join(rootDir, 'src/index.js')], {
  env: {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    MCP_TOKEN: token,
    MACHINE_NAME: 'smoke-test',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

child.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
child.stderr.on('data', (d) => process.stderr.write(`[server-err] ${d}`));

async function waitForHealth(timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Server health check timed out');
}

try {
  const health = await waitForHealth();
  console.log('1. Health OK:', health);

  const unauth = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST' });
  if (unauth.status !== 401) {
    throw new Error(`Expected 401 without token, got ${unauth.status}`);
  }
  console.log('2. Auth rejection OK (401)');

  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: {
      headers: { Authorization: `Bearer ${token}` },
    },
  });
  const client = new Client({ name: 'smoke-client', version: '1.0.0' });
  await client.connect(transport);

  const { tools } = await client.listTools();
  console.log(
    `3. Listed ${tools.length} tools:`,
    tools.map((t) => t.name).join(', ')
  );

  const sysInfo = await client.callTool({ name: 'get_system_info', arguments: {} });
  console.log('4. get_system_info OK:', sysInfo.content[0].text.slice(0, 160).replace(/\n/g, ' '));

  const cmdRes = await client.callTool({
    name: 'run_command',
    arguments: { command: 'echo "hello-remote-pc-中文测试"' },
  });
  console.log('5. run_command OK:', cmdRes.content[0].text.replace(/\n/g, ' | '));

  const dirRes = await client.callTool({
    name: 'list_dir',
    arguments: { path: rootDir, limit: 10 },
  });
  console.log('6. list_dir OK:', dirRes.content[0].text.slice(0, 140).replace(/\n/g, ' '));

  const winRes = await client.callTool({ name: 'list_windows', arguments: {} });
  console.log(
    '7. list_windows:',
    winRes.isError ? `WARN (${winRes.content[0].text.slice(0, 120)})` : `OK (${winRes.content[0].text.length} chars)`
  );

  const shotRes = await client.callTool({
    name: 'take_screenshot',
    arguments: { maxWidth: 640 },
  });
  console.log(
    '8. take_screenshot:',
    shotRes.isError
      ? `WARN (${shotRes.content[0].text.slice(0, 120)})`
      : `OK (${shotRes.content.map((c) => c.type).join('+')})`
  );

  await client.close();
  console.log('\nALL CORE SMOKE TESTS PASSED!');
} finally {
  child.kill('SIGTERM');
}
