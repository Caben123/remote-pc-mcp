import os from 'node:os';
import { detectTailscaleIps } from '../config.js';
import { getDefaultShellInfo } from './shell.js';

export function registerSystemTools(server, config) {
  server.tool(
    'get_system_info',
    'Get operating system, hostname, user, home directory, shell, and Tailscale IP information for this remote computer. Call this first if you are unsure whether this machine is macOS or Windows.',
    {},
    async () => {
      const info = {
        machineName: config.machineName,
        platform: process.platform,
        osType: os.type(),
        osRelease: os.release(),
        arch: process.arch,
        hostname: os.hostname(),
        username: os.userInfo().username,
        homeDir: os.homedir(),
        tempDir: os.tmpdir(),
        defaultShell: getDefaultShellInfo(),
        tailscaleIps: detectTailscaleIps(),
        desktopToolsEnabled: config.enableDesktopTools,
        allowedRoots: config.allowedRoots.length > 0 ? config.allowedRoots : ['<unrestricted>'],
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(info, null, 2) }],
      };
    }
  );
}
