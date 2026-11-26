import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { resolveSafePath } from '../config.js';

export function getWindowsPowerShellPath() {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const builtIn = path.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  return fs.existsSync(builtIn) ? builtIn : 'powershell.exe';
}

export function getDefaultShellInfo() {
  if (process.platform === 'win32') {
    return { kind: 'powershell', executable: getWindowsPowerShellPath() };
  }
  const zsh = '/bin/zsh';
  return {
    kind: fs.existsSync(zsh) ? 'zsh' : 'sh',
    executable: fs.existsSync(zsh) ? zsh : '/bin/sh',
  };
}

function truncateText(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false };
  const headLen = Math.floor(maxChars * 0.7);
  const tailLen = maxChars - headLen;
  const omitted = text.length - maxChars;
  return {
    text: `${text.slice(0, headLen)}\n\n... [truncated ${omitted} chars] ...\n\n${text.slice(
      text.length - tailLen
    )}`,
    truncated: true,
  };
}

export function execSubprocess(executable, args, options = {}) {
  const { cwd = os.homedir(), timeoutMs = 60000, maxOutputChars = 40000, env } = options;
  return new Promise((resolve) => {
    const startTime = Date.now();
    const child = spawn(executable, args, {
      cwd,
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
        } else {
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 2000).unref();
        }
      } catch {
        // ignore kill errors
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        timedOut,
        durationMs: Date.now() - startTime,
        stdout: '',
        stderr: String(err.message || err),
        truncated: false,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const out = truncateText(stdout, maxOutputChars);
      const errOut = truncateText(stderr, Math.floor(maxOutputChars / 2));
      resolve({
        exitCode: code ?? (timedOut ? -1 : 0),
        timedOut,
        durationMs: Date.now() - startTime,
        stdout: out.text,
        stderr: errOut.text,
        truncated: out.truncated || errOut.truncated,
      });
    });
  });
}

export function runPowerShellEncoded(script, options = {}) {
  const utf8Preamble =
    '$ErrorActionPreference = "Stop"\n' +
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n' +
    '[Console]::InputEncoding = [System.Text.Encoding]::UTF8\n' +
    '$OutputEncoding = [System.Text.Encoding]::UTF8\n';
  const fullScript = utf8Preamble + script;
  const encoded = Buffer.from(fullScript, 'utf16le').toString('base64');
  return execSubprocess(
    getWindowsPowerShellPath(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    options
  );
}

export function registerShellTools(server, config) {
  server.tool(
    'run_command',
    'Execute a shell command on this remote computer. Uses built-in /bin/zsh on macOS and built-in Windows PowerShell (UTF-8) on Windows.',
    {
      command: z.string().min(1).describe('The shell command to execute.'),
      cwd: z
        .string()
        .optional()
        .describe('Working directory (defaults to the user home directory). Supports ~.'),
      shell: z
        .enum(['default', 'zsh', 'bash', 'powershell', 'cmd'])
        .optional()
        .default('default')
        .describe('Optional shell override. Leave as "default" in most cases.'),
      timeoutMs: z
        .number()
        .int()
        .min(1000)
        .max(300000)
        .optional()
        .describe('Command timeout in milliseconds (default from server config, max 300000).'),
    },
    async ({ command, cwd, shell, timeoutMs }) => {
      const workDir = cwd ? resolveSafePath(cwd, config.allowedRoots) : os.homedir();
      const timeout = timeoutMs ?? config.commandTimeoutMs;
      let result;

      if (process.platform === 'win32') {
        if (shell === 'cmd') {
          const cmdExe = process.env.ComSpec || 'cmd.exe';
          result = await execSubprocess(cmdExe, ['/d', '/s', '/c', `chcp 65001>nul & ${command}`], {
            cwd: workDir,
            timeoutMs: timeout,
            maxOutputChars: config.maxOutputChars,
          });
        } else {
          const psScript =
            '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n' +
            '[Console]::InputEncoding = [System.Text.Encoding]::UTF8\n' +
            '$OutputEncoding = [System.Text.Encoding]::UTF8\n' +
            command;
          const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
          result = await execSubprocess(
            getWindowsPowerShellPath(),
            [
              '-NoProfile',
              '-NonInteractive',
              '-ExecutionPolicy',
              'Bypass',
              '-EncodedCommand',
              encoded,
            ],
            {
              cwd: workDir,
              timeoutMs: timeout,
              maxOutputChars: config.maxOutputChars,
            }
          );
        }
      } else {
        let exe = '/bin/zsh';
        if (shell === 'bash') {
          exe = '/bin/bash';
        } else if (!fs.existsSync(exe)) {
          exe = '/bin/sh';
        }
        result = await execSubprocess(exe, ['-lc', command], {
          cwd: workDir,
          timeoutMs: timeout,
          maxOutputChars: config.maxOutputChars,
        });
      }

      const summary = [
        `exitCode: ${result.exitCode}`,
        `timedOut: ${result.timedOut}`,
        `durationMs: ${result.durationMs}`,
        `cwd: ${workDir}`,
        result.truncated ? 'truncated: true' : null,
        '--- stdout ---',
        result.stdout || '(empty)',
        result.stderr ? `--- stderr ---\n${result.stderr}` : null,
      ]
        .filter((v) => v !== null)
        .join('\n');

      return {
        content: [{ type: 'text', text: summary }],
        isError: result.exitCode !== 0 || result.timedOut,
      };
    }
  );
}
