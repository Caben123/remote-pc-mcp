import { z } from 'zod';
import { resolveSafePath } from '../config.js';
import * as macos from '../platform/macos.js';
import * as windows from '../platform/windows.js';

function getPlatformDriver() {
  if (process.platform === 'darwin') return macos;
  if (process.platform === 'win32') return windows;
  throw new Error(
    `Desktop GUI tools are supported on macOS and Windows only (current platform: ${process.platform}).`
  );
}

export function registerDesktopTools(server, config) {
  if (!config.enableDesktopTools) return;

  server.tool(
    'take_screenshot',
    'Capture a screenshot of the remote computer screen and return it as an image so you can inspect the desktop.',
    {
      display: z
        .number()
        .int()
        .min(0)
        .optional()
        .default(1)
        .describe('Display index (1 = primary display; 0 = all displays on Windows).'),
      maxWidth: z
        .number()
        .int()
        .min(320)
        .max(3840)
        .optional()
        .describe('Max width in pixels to scale down to (defaults to server SCREENSHOT_MAX_WIDTH).'),
      savePath: z
        .string()
        .optional()
        .describe('Optional file path on the remote computer to also save the screenshot.'),
    },
    async ({ display, maxWidth, savePath }) => {
      const driver = getPlatformDriver();
      const targetSave = savePath ? resolveSafePath(savePath, config.allowedRoots) : undefined;
      const shot = await driver.takeScreenshot({
        display,
        maxWidth: maxWidth ?? config.screenshotMaxWidth,
        savePath: targetSave,
      });

      return {
        content: [
          {
            type: 'image',
            data: shot.base64,
            mimeType: shot.mimeType,
          },
          {
            type: 'text',
            text: JSON.stringify({
              mimeType: shot.mimeType,
              bytes: shot.bytes,
              savedTo: shot.savedTo,
            }),
          },
        ],
      };
    }
  );

  server.tool(
    'list_windows',
    'List visible desktop windows (application name, PID, title, position, size, and frontmost status) on this remote computer.',
    {},
    async () => {
      const driver = getPlatformDriver();
      const windowsList = await driver.listWindows();
      return {
        content: [{ type: 'text', text: JSON.stringify(windowsList, null, 2) }],
      };
    }
  );

  server.tool(
    'focus_window',
    'Bring an application or window to the foreground on this remote computer.',
    {
      appName: z
        .string()
        .optional()
        .describe('Application/process name (e.g. "Google Chrome", "Safari", "notepad", "Code").'),
      windowTitle: z
        .string()
        .optional()
        .describe('Optional partial window title to match.'),
    },
    async ({ appName, windowTitle }) => {
      if (!appName && !windowTitle) {
        throw new Error('Provide at least one of appName or windowTitle.');
      }
      const driver = getPlatformDriver();
      const res = await driver.focusWindow({ appName, windowTitle });
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }
  );

  server.tool(
    'read_ui_elements',
    'Inspect the accessibility / UI control tree (buttons, inputs, labels, bounds) of the frontmost or specified application window.',
    {
      appName: z
        .string()
        .optional()
        .describe('Optional application/process name. Defaults to the currently focused window.'),
      maxDepth: z.number().int().min(1).max(8).optional().default(4),
      maxElements: z.number().int().min(10).max(300).optional().default(120),
    },
    async ({ appName, maxDepth, maxElements }) => {
      const driver = getPlatformDriver();
      const tree = await driver.readUiElements({ appName, maxDepth, maxElements });
      return {
        content: [{ type: 'text', text: JSON.stringify(tree, null, 2) }],
      };
    }
  );

  server.tool(
    'mouse_click',
    'Click at screen coordinates (x, y) on this remote computer. Take a screenshot or read_ui_elements first to determine accurate coordinates.',
    {
      x: z.number().describe('Horizontal screen coordinate in pixels.'),
      y: z.number().describe('Vertical screen coordinate in pixels.'),
      button: z.enum(['left', 'right']).optional().default('left'),
      clickCount: z.number().int().min(1).max(3).optional().default(1),
    },
    async ({ x, y, button, clickCount }) => {
      const driver = getPlatformDriver();
      const res = await driver.mouseClick({ x, y, button, clickCount });
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }
  );

  server.tool(
    'keyboard_type',
    'Type text into the currently focused field on this remote computer. Defaults to clipboard paste so Chinese and Unicode text work reliably.',
    {
      text: z.string().min(1).describe('Text to type.'),
      useClipboard: z
        .boolean()
        .optional()
        .default(true)
        .describe('Use clipboard paste (recommended for Chinese/Unicode).'),
    },
    async ({ text, useClipboard }) => {
      const driver = getPlatformDriver();
      const res = await driver.keyboardType({ text, useClipboard });
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }
  );

  server.tool(
    'keyboard_hotkey',
    'Send a key or keyboard shortcut (e.g. ["cmd", "c"], ["ctrl", "s"], ["enter"], ["esc"]).',
    {
      keys: z
        .array(z.string().min(1))
        .min(1)
        .max(5)
        .describe('Keys to press simultaneously, e.g. ["ctrl", "c"] or ["cmd", "space"].'),
    },
    async ({ keys }) => {
      const driver = getPlatformDriver();
      const res = await driver.keyboardHotkey({ keys });
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }
  );
}
