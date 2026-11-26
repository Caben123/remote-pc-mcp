import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { resolveSafePath } from '../config.js';

export function registerFilesystemTools(server, config) {
  server.tool(
    'read_file',
    'Read text contents from a file on this remote computer. Supports optional 1-based line ranges.',
    {
      path: z.string().min(1).describe('File path (supports ~ for home directory).'),
      startLine: z.number().int().min(1).optional().describe('Optional 1-based start line.'),
      endLine: z.number().int().min(1).optional().describe('Optional 1-based inclusive end line.'),
    },
    async ({ path: filePath, startLine, endLine }) => {
      const target = resolveSafePath(filePath, config.allowedRoots);
      const stat = await fs.stat(target);
      if (!stat.isFile()) {
        throw new Error(`Not a regular file: ${target}`);
      }
      if (stat.size > 5 * 1024 * 1024 && !startLine && !endLine) {
        throw new Error(
          `File is ${(stat.size / 1024 / 1024).toFixed(2)} MB. Please specify startLine/endLine or read via run_command.`
        );
      }

      const content = await fs.readFile(target, 'utf8');
      const lines = content.split(/\r?\n/);
      const from = startLine ? Math.max(1, startLine) : 1;
      const to = endLine ? Math.min(lines.length, endLine) : lines.length;
      const slice = lines.slice(from - 1, to).join('\n');
      const clipped =
        slice.length > config.maxOutputChars
          ? `${slice.slice(0, config.maxOutputChars)}\n\n... [truncated; use startLine/endLine to read more]`
          : slice;

      return {
        content: [
          {
            type: 'text',
            text: `File: ${target}\nLines: ${from}-${to} of ${lines.length}\n---\n${clipped}`,
          },
        ],
      };
    }
  );

  server.tool(
    'write_file',
    'Create, overwrite, or append to a text file on this remote computer. Parent directories are created automatically.',
    {
      path: z.string().min(1).describe('Destination file path (supports ~).'),
      content: z.string().describe('UTF-8 text content to write.'),
      append: z
        .boolean()
        .optional()
        .default(false)
        .describe('If true, append to the end of the file instead of overwriting.'),
    },
    async ({ path: filePath, content, append }) => {
      const target = resolveSafePath(filePath, config.allowedRoots);
      await fs.mkdir(path.dirname(target), { recursive: true });
      if (append) {
        await fs.appendFile(target, content, 'utf8');
      } else {
        await fs.writeFile(target, content, 'utf8');
      }
      const stat = await fs.stat(target);
      return {
        content: [
          {
            type: 'text',
            text: `${append ? 'Appended to' : 'Wrote'} ${target} (${stat.size} bytes total).`,
          },
        ],
      };
    }
  );

  server.tool(
    'list_dir',
    'List files and subdirectories in a directory on this remote computer.',
    {
      path: z.string().optional().default('~').describe('Directory path (defaults to ~).'),
      showHidden: z
        .boolean()
        .optional()
        .default(false)
        .describe('Include dotfiles/hidden entries starting with "."'),
      limit: z.number().int().min(1).max(500).optional().default(200),
    },
    async ({ path: dirPath, showHidden, limit }) => {
      const target = resolveSafePath(dirPath, config.allowedRoots);
      const entries = await fs.readdir(target, { withFileTypes: true });
      const filtered = entries.filter((e) => showHidden || !e.name.startsWith('.'));
      const sliced = filtered.slice(0, limit);

      const details = await Promise.all(
        sliced.map(async (entry) => {
          const full = path.join(target, entry.name);
          let size = null;
          let mtime = null;
          try {
            const st = await fs.lstat(full);
            size = st.size;
            mtime = st.mtime.toISOString();
          } catch {
            // ignore stat error on restricted files
          }
          const type = entry.isDirectory()
            ? 'dir'
            : entry.isSymbolicLink()
              ? 'symlink'
              : 'file';
          return { name: entry.name, type, size, mtime };
        })
      );

      details.sort((a, b) => {
        if (a.type === 'dir' && b.type !== 'dir') return -1;
        if (a.type !== 'dir' && b.type === 'dir') return 1;
        return a.name.localeCompare(b.name);
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                directory: target,
                total: filtered.length,
                returned: details.length,
                entries: details,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );
}
