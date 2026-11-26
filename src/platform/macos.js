import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execSubprocess } from '../tools/shell.js';

const CLICK_HELPER_PATH = path.join(os.tmpdir(), 'remote-pc-mcp-mac-click');

const SWIFT_CLICK_SOURCE = `
import Foundation
import CoreGraphics

let args = CommandLine.arguments
guard args.count >= 5,
      let x = Double(args[1]),
      let y = Double(args[2]),
      let clickCount = Int(args[4]) else {
    fputs("Usage: click <x> <y> <left|right> <count>\\n", stderr)
    exit(1)
}
let button = args[3]
let pt = CGPoint(x: x, y: y)
let downType: CGEventType = (button == "right") ? .rightMouseDown : .leftMouseDown
let upType: CGEventType = (button == "right") ? .rightMouseUp : .leftMouseUp
let mouseBtn: CGMouseButton = (button == "right") ? .right : .left

if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: mouseBtn) {
    move.post(tap: .cghidEventTap)
    usleep(20000)
}
for i in 1...max(1, clickCount) {
    if let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: pt, mouseButton: mouseBtn),
       let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: pt, mouseButton: mouseBtn) {
        down.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        up.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        down.post(tap: .cghidEventTap)
        usleep(30000)
        up.post(tap: .cghidEventTap)
        usleep(40000)
    }
}
`;

async function runJxa(script, env = {}, timeoutMs = 20000) {
  const res = await execSubprocess('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], {
    timeoutMs,
    env,
  });
  if (res.exitCode !== 0) {
    const msg = (res.stderr || res.stdout || '').trim();
    if (/not allowed assistive access|assistive|1719|1002/i.test(msg)) {
      throw new Error(
        `macOS Accessibility permission required. Go to System Settings -> Privacy & Security -> Accessibility and allow your terminal / node binary.\nRaw error: ${msg}`
      );
    }
    throw new Error(msg || `osascript exited with code ${res.exitCode}`);
  }
  return res.stdout.trim();
}

export async function takeScreenshot({ display = 1, maxWidth = 1440, savePath } = {}) {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const rawPng = path.join(os.tmpdir(), `remote-pc-mcp-shot-${stamp}.png`);
  const outJpg = path.join(os.tmpdir(), `remote-pc-mcp-shot-${stamp}.jpg`);

  try {
    const captureArgs = ['-x', '-t', 'png'];
    if (display && display > 0) {
      captureArgs.push('-D', String(display));
    }
    captureArgs.push(rawPng);

    const cap = await execSubprocess('/usr/sbin/screencapture', captureArgs, { timeoutMs: 15000 });
    if (cap.exitCode !== 0) {
      throw new Error(
        `screencapture failed (check System Settings -> Privacy & Security -> Screen Recording): ${cap.stderr || cap.stdout}`
      );
    }

    let finalPath = rawPng;
    let mimeType = 'image/png';

    const resize = await execSubprocess(
      '/usr/bin/sips',
      ['-Z', String(maxWidth), '-s', 'format', 'jpeg', '-s', 'formatOptions', '82', rawPng, '--out', outJpg],
      { timeoutMs: 15000 }
    );
    if (resize.exitCode === 0) {
      finalPath = outJpg;
      mimeType = 'image/jpeg';
    }

    const buf = await fs.readFile(finalPath);
    if (savePath) {
      await fs.mkdir(path.dirname(savePath), { recursive: true });
      await fs.copyFile(finalPath, savePath);
    }

    return {
      base64: buf.toString('base64'),
      mimeType,
      bytes: buf.length,
      savedTo: savePath || null,
    };
  } finally {
    await fs.rm(rawPng, { force: true }).catch(() => {});
    await fs.rm(outJpg, { force: true }).catch(() => {});
  }
}

export async function listWindows() {
  const script = `
const se = Application("System Events");
const procs = se.applicationProcesses.whose({ backgroundOnly: false })();
const out = [];
for (const p of procs) {
  try {
    const appName = p.name();
    const pid = p.unixId();
    const frontmost = Boolean(p.frontmost());
    let wins = [];
    try { wins = p.windows(); } catch (e) {}
    if (wins.length === 0) {
      out.push({ appName, pid, frontmost, title: "", position: null, size: null });
      continue;
    }
    for (const w of wins) {
      let title = "", pos = null, size = null;
      try { title = String(w.name() || ""); } catch (e) {}
      try { pos = w.position(); } catch (e) {}
      try { size = w.size(); } catch (e) {}
      out.push({ appName, pid, frontmost, title, position: pos, size });
    }
  } catch (e) {}
}
JSON.stringify(out);
`;
  const raw = await runJxa(script);
  return JSON.parse(raw || '[]');
}

export async function focusWindow({ appName, windowTitle }) {
  const script = `
const env = ObjC.unwrap($.NSProcessInfo.processInfo.environment);
const targetApp = env.TARGET_APP ? ObjC.unwrap(env.TARGET_APP) : "";
const targetTitle = env.TARGET_TITLE ? ObjC.unwrap(env.TARGET_TITLE) : "";
const se = Application("System Events");
let matchedApp = targetApp;

if (!matchedApp && targetTitle) {
  const procs = se.applicationProcesses.whose({ backgroundOnly: false })();
  for (const p of procs) {
    try {
      for (const w of p.windows()) {
        const t = String(w.name() || "");
        if (t.toLowerCase().includes(targetTitle.toLowerCase())) {
          matchedApp = p.name();
          break;
        }
      }
      if (matchedApp) break;
    } catch (e) {}
  }
}

if (!matchedApp) {
  throw new Error("Could not find matching application or window.");
}

Application(matchedApp).activate();
delay(0.15);

if (targetTitle) {
  try {
    const proc = se.applicationProcesses.byName(matchedApp);
    for (const w of proc.windows()) {
      const t = String(w.name() || "");
      if (t.toLowerCase().includes(targetTitle.toLowerCase())) {
        w.actions.byName("AXRaise").perform();
        break;
      }
    }
  } catch (e) {}
}

JSON.stringify({ focusedApp: matchedApp, requestedTitle: targetTitle || null });
`;
  const raw = await runJxa(
    `ObjC.import("Foundation");\n${script}`,
    { TARGET_APP: appName || '', TARGET_TITLE: windowTitle || '' }
  );
  return JSON.parse(raw);
}

export async function readUiElements({ appName, maxDepth = 4, maxElements = 120 } = {}) {
  const script = `
ObjC.import("Foundation");
const env = ObjC.unwrap($.NSProcessInfo.processInfo.environment);
const targetApp = env.TARGET_APP ? ObjC.unwrap(env.TARGET_APP) : "";
const maxDepth = Number(env.MAX_DEPTH ? ObjC.unwrap(env.MAX_DEPTH) : "4") || 4;
const maxElements = Number(env.MAX_ELEMENTS ? ObjC.unwrap(env.MAX_ELEMENTS) : "120") || 120;

const se = Application("System Events");
let proc = null;
if (targetApp) {
  proc = se.applicationProcesses.byName(targetApp);
} else {
  const fronts = se.applicationProcesses.whose({ frontmost: true })();
  if (fronts.length > 0) proc = fronts[0];
}
if (!proc) throw new Error("No target or frontmost application found.");

const appTitle = proc.name();
const wins = proc.windows();
if (!wins || wins.length === 0) {
  JSON.stringify({ appName: appTitle, windowTitle: null, elements: [] });
} else {
  const win = wins[0];
  let winTitle = "";
  try { winTitle = String(win.name() || ""); } catch (e) {}

  const items = [];
  function walk(el, depth) {
    if (items.length >= maxElements || depth > maxDepth) return;
    let role = "", title = "", desc = "", val = "", pos = null, size = null;
    try { role = String(el.role() || ""); } catch (e) {}
    try { title = String(el.title() || ""); } catch (e) {}
    try { desc = String(el.description() || ""); } catch (e) {}
    try {
      const v = el.value();
      if (v !== null && v !== undefined) val = String(v).slice(0, 120);
    } catch (e) {}
    try { pos = el.position(); } catch (e) {}
    try { size = el.size(); } catch (e) {}

    if (title || desc || val || /Button|TextField|TextArea|MenuItem|CheckBox|RadioButton|PopUpButton|Link|Tab/i.test(role)) {
      items.push({ depth, role, title, description: desc, value: val, position: pos, size });
    }
    if (depth < maxDepth && items.length < maxElements) {
      let children = [];
      try { children = el.uiElements(); } catch (e) {}
      for (const c of children) {
        if (items.length >= maxElements) break;
        walk(c, depth + 1);
      }
    }
  }
  walk(win, 0);
  JSON.stringify({ appName: appTitle, windowTitle: winTitle, count: items.length, elements: items });
}
`;
  const raw = await runJxa(
    script,
    {
      TARGET_APP: appName || '',
      MAX_DEPTH: String(maxDepth),
      MAX_ELEMENTS: String(maxElements),
    },
    25000
  );
  return JSON.parse(raw);
}

async function ensureClickHelper() {
  try {
    await fs.access(CLICK_HELPER_PATH);
    return CLICK_HELPER_PATH;
  } catch {
    const srcPath = path.join(os.tmpdir(), 'remote-pc-mcp-mac-click.swift');
    await fs.writeFile(srcPath, SWIFT_CLICK_SOURCE, 'utf8');
    const compile = await execSubprocess(
      '/usr/bin/swiftc',
      ['-O', srcPath, '-o', CLICK_HELPER_PATH],
      { timeoutMs: 30000 }
    );
    await fs.rm(srcPath, { force: true }).catch(() => {});
    if (compile.exitCode !== 0) {
      throw new Error(
        `Failed to compile built-in macOS click helper via swiftc. Install Command Line Tools (xcode-select --install) or cliclick.\n${compile.stderr || compile.stdout}`
      );
    }
    return CLICK_HELPER_PATH;
  }
}

export async function mouseClick({ x, y, button = 'left', clickCount = 1 }) {
  const helper = await ensureClickHelper();
  const res = await execSubprocess(
    helper,
    [String(Math.round(x)), String(Math.round(y)), button, String(clickCount)],
    { timeoutMs: 10000 }
  );
  if (res.exitCode !== 0) {
    throw new Error(res.stderr || res.stdout || 'macOS mouse click failed');
  }
  return { clicked: true, x: Math.round(x), y: Math.round(y), button, clickCount };
}

export async function keyboardType({ text, useClipboard = true }) {
  if (!useClipboard) {
    const script = `
ObjC.import("Foundation");
const env = ObjC.unwrap($.NSProcessInfo.processInfo.environment);
const txt = env.TYPE_TEXT ? ObjC.unwrap(env.TYPE_TEXT) : "";
Application("System Events").keystroke(txt);
"ok";
`;
    await runJxa(script, { TYPE_TEXT: text });
    return { typed: true, length: text.length, method: 'keystroke' };
  }

  // Clipboard paste supports Chinese/Unicode reliably on macOS
  const prevClip = await execSubprocess('/usr/bin/pbpaste', [], { timeoutMs: 5000 });
  const setClip = await execSubprocess('/bin/zsh', ['-c', 'printf "%s" "$TYPE_TEXT" | /usr/bin/pbcopy'], {
    timeoutMs: 5000,
    env: { TYPE_TEXT: text },
  });
  if (setClip.exitCode !== 0) {
    throw new Error(`pbcopy failed: ${setClip.stderr}`);
  }

  try {
    await runJxa('Application("System Events").keystroke("v", { using: "command down" }); "ok";');
    await new Promise((r) => setTimeout(r, 150));
  } finally {
    if (prevClip.exitCode === 0) {
      await execSubprocess('/bin/zsh', ['-c', 'printf "%s" "$PREV_CLIP" | /usr/bin/pbcopy'], {
        timeoutMs: 5000,
        env: { PREV_CLIP: prevClip.stdout },
      }).catch(() => {});
    }
  }
  return { typed: true, length: text.length, method: 'clipboard' };
}

const MAC_KEY_CODES = {
  enter: 36,
  return: 36,
  tab: 48,
  space: 49,
  backspace: 51,
  delete: 51,
  forwarddelete: 117,
  esc: 53,
  escape: 53,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
  home: 115,
  end: 119,
  pageup: 116,
  pagedown: 121,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
};

const MAC_MODIFIERS = {
  cmd: 'command down',
  command: 'command down',
  meta: 'command down',
  super: 'command down',
  ctrl: 'control down',
  control: 'control down',
  alt: 'option down',
  option: 'option down',
  shift: 'shift down',
};

export async function keyboardHotkey({ keys }) {
  const mods = [];
  let mainKey = null;
  for (const raw of keys) {
    const k = String(raw).trim().toLowerCase();
    if (MAC_MODIFIERS[k]) {
      mods.push(MAC_MODIFIERS[k]);
    } else {
      mainKey = k;
    }
  }
  if (!mainKey) {
    throw new Error(`No non-modifier key specified in keys: ${JSON.stringify(keys)}`);
  }

  const usingClause = mods.length > 0 ? `, { using: ${JSON.stringify(mods)} }` : '';
  let script;
  if (MAC_KEY_CODES[mainKey] !== undefined) {
    script = `Application("System Events").keyCode(${MAC_KEY_CODES[mainKey]}${usingClause}); "ok";`;
  } else if (mainKey.length === 1) {
    script = `Application("System Events").keystroke(${JSON.stringify(mainKey)}${usingClause}); "ok";`;
  } else {
    throw new Error(`Unsupported key name for macOS: "${mainKey}"`);
  }

  await runJxa(script);
  return { sent: true, keys };
}
