import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPowerShellEncoded } from '../tools/shell.js';

async function psJson(script, env = {}, timeoutMs = 25000) {
  const res = await runPowerShellEncoded(script, { env, timeoutMs });
  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || `PowerShell exited with code ${res.exitCode}`).trim());
  }
  const text = res.stdout.trim();
  if (!text) return null;
  return JSON.parse(text);
}

export async function takeScreenshot({ display = 1, maxWidth = 1440, savePath } = {}) {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const outJpg = path.join(os.tmpdir(), `remote-pc-mcp-shot-${stamp}.jpg`);

  const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System.Runtime.InteropServices;
public class DpiHelper {
    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();
}
"@
[DpiHelper]::SetProcessDPIAware() | Out-Null

$screens = [System.Windows.Forms.Screen]::AllScreens
$idx = [int]$env:DISPLAY_INDEX - 1
if ($idx -ge 0 -and $idx -lt $screens.Length) {
    $bounds = $screens[$idx].Bounds
} else {
    $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
}

$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$g.Dispose()

$maxW = [int]$env:MAX_WIDTH
$finalBmp = $bmp
if ($maxW -gt 0 -and $bmp.Width -gt $maxW) {
    $newH = [int]([Math]::Round($bmp.Height * ($maxW / [double]$bmp.Width)))
    $resized = New-Object System.Drawing.Bitmap($maxW, $newH)
    $rg = [System.Drawing.Graphics]::FromImage($resized)
    $rg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $rg.DrawImage($bmp, 0, 0, $maxW, $newH)
    $rg.Dispose()
    $bmp.Dispose()
    $finalBmp = $resized
}

$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
$ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]82)
$finalBmp.Save($env:OUT_PATH, $codec, $ep)
$w = $finalBmp.Width
$h = $finalBmp.Height
$finalBmp.Dispose()

@{ width = $w; height = $h; path = $env:OUT_PATH } | ConvertTo-Json -Compress
`;

  try {
    await psJson(script, {
      DISPLAY_INDEX: String(display),
      MAX_WIDTH: String(maxWidth),
      OUT_PATH: outJpg,
    });

    const buf = await fs.readFile(outJpg);
    if (savePath) {
      await fs.mkdir(path.dirname(savePath), { recursive: true });
      await fs.copyFile(outJpg, savePath);
    }

    return {
      base64: buf.toString('base64'),
      mimeType: 'image/jpeg',
      bytes: buf.length,
      savedTo: savePath || null,
    };
  } finally {
    await fs.rm(outJpg, { force: true }).catch(() => {});
  }
}

export async function listWindows() {
  const script = `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public class WinEnum {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int maxCount);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    public class WinInfo {
        public string appName;
        public uint pid;
        public bool frontmost;
        public string title;
        public int[] position;
        public int[] size;
    }

    public static List<WinInfo> GetAll() {
        var list = new List<WinInfo>();
        var fg = GetForegroundWindow();
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len == 0) return true;
            var sb = new StringBuilder(len + 1);
            GetWindowText(hWnd, sb, sb.Capacity);
            string title = sb.ToString().Trim();
            if (string.IsNullOrEmpty(title)) return true;
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            string procName = "";
            try { procName = Process.GetProcessById((int)pid).ProcessName; } catch {}
            RECT r;
            GetWindowRect(hWnd, out r);
            list.Add(new WinInfo {
                appName = procName,
                pid = pid,
                frontmost = (hWnd == fg),
                title = title,
                position = new int[] { r.Left, r.Top },
                size = new int[] { r.Right - r.Left, r.Bottom - r.Top }
            });
            return true;
        }, IntPtr.Zero);
        return list;
    }
}
"@
[WinEnum]::GetAll() | ConvertTo-Json -Depth 4 -Compress
`;
  const data = await psJson(script);
  if (!data) return [];
  return Array.isArray(data) ? data : [data];
}

export async function focusWindow({ appName, windowTitle }) {
  const script = `
Add-Type @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public class WinFocus {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int maxCount);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);

    public static string Focus(string appName, string titleFilter) {
        IntPtr found = IntPtr.Zero;
        string foundTitle = "";
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len == 0) return true;
            var sb = new StringBuilder(len + 1);
            GetWindowText(hWnd, sb, sb.Capacity);
            string title = sb.ToString();
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            string procName = "";
            try { procName = Process.GetProcessById((int)pid).ProcessName; } catch {}

            bool appOk = string.IsNullOrEmpty(appName) || procName.IndexOf(appName, StringComparison.OrdinalIgnoreCase) >= 0;
            bool titleOk = string.IsNullOrEmpty(titleFilter) || title.IndexOf(titleFilter, StringComparison.OrdinalIgnoreCase) >= 0;
            if (appOk && titleOk) {
                found = hWnd;
                foundTitle = title;
                return false;
            }
            return true;
        }, IntPtr.Zero);

        if (found == IntPtr.Zero) return "";
        ShowWindow(found, 9);
        SetForegroundWindow(found);
        return foundTitle;
    }
}
"@
$title = [WinFocus]::Focus($env:TARGET_APP, $env:TARGET_TITLE)
if (-not $title) { throw "No matching visible window found." }
@{ focusedTitle = $title; requestedApp = $env:TARGET_APP } | ConvertTo-Json -Compress
`;
  return await psJson(script, {
    TARGET_APP: appName || '',
    TARGET_TITLE: windowTitle || '',
  });
}

export async function readUiElements({ appName, maxDepth = 4, maxElements = 120 } = {}) {
  const script = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinFg {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@

$targetApp = $env:TARGET_APP
$maxDepth = [int]$env:MAX_DEPTH
$maxElements = [int]$env:MAX_ELEMENTS

$root = $null
if ($targetApp) {
    $proc = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.ProcessName -like "*$targetApp*" } | Select-Object -First 1
    if ($proc) {
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
    }
} else {
    $fg = [WinFg]::GetForegroundWindow()
    if ($fg -ne [IntPtr]::Zero) {
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($fg)
    }
}

if (-not $root) { throw "No target or foreground window found." }

$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$items = New-Object System.Collections.ArrayList

function Walk-Element($el, $depth) {
    if ($items.Count -ge $maxElements -or $depth -gt $maxDepth -or -not $el) { return }
    try {
        $c = $el.Current
        $rect = $c.BoundingRectangle
        $val = ""
        try {
            $vp = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
                $val = [string]$vp.Current.Value
                if ($val.Length -gt 120) { $val = $val.Substring(0, 120) }
            }
        } catch {}

        $role = $c.ControlType.ProgrammaticName -replace '^ControlType\\.', ''
        if ($c.Name -or $c.AutomationId -or $val -or $role -match 'Button|Edit|MenuItem|CheckBox|RadioButton|ComboBox|Hyperlink|TabItem|ListItem') {
            $pos = $null
            $sz = $null
            if (-not [double]::IsInfinity($rect.X) -and -not [double]::IsInfinity($rect.Width)) {
                $pos = @([int][Math]::Round($rect.X), [int][Math]::Round($rect.Y))
                $sz = @([int][Math]::Round($rect.Width), [int][Math]::Round($rect.Height))
            }
            [void]$items.Add(@{
                depth = $depth
                role = $role
                title = $c.Name
                automationId = $c.AutomationId
                value = $val
                position = $pos
                size = $sz
            })
        }
        if ($depth -lt $maxDepth -and $items.Count -lt $maxElements) {
            $child = $walker.GetFirstChild($el)
            while ($child -and $items.Count -lt $maxElements) {
                Walk-Element $child ($depth + 1)
                $child = $walker.GetNextSibling($child)
            }
        }
    } catch {}
}

Walk-Element $root 0
@{
    windowTitle = $root.Current.Name
    count = $items.Count
    elements = $items
} | ConvertTo-Json -Depth 5 -Compress
`;
  return await psJson(
    script,
    {
      TARGET_APP: appName || '',
      MAX_DEPTH: String(maxDepth),
      MAX_ELEMENTS: String(maxElements),
    },
    30000
  );
}

export async function mouseClick({ x, y, button = 'left', clickCount = 1 }) {
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Threading;

public class WinMouse {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);

    public static void Click(int x, int y, string button, int count) {
        SetProcessDPIAware();
        SetCursorPos(x, y);
        Thread.Sleep(25);
        uint down = button == "right" ? 0x0008u : 0x0002u;
        uint up = button == "right" ? 0x0010u : 0x0004u;
        for (int i = 0; i < Math.Max(1, count); i++) {
            mouse_event(down, 0, 0, 0, UIntPtr.Zero);
            Thread.Sleep(30);
            mouse_event(up, 0, 0, 0, UIntPtr.Zero);
            Thread.Sleep(45);
        }
    }
}
"@
[WinMouse]::Click([int]$env:CLICK_X, [int]$env:CLICK_Y, $env:CLICK_BTN, [int]$env:CLICK_COUNT)
@{ clicked = $true; x = [int]$env:CLICK_X; y = [int]$env:CLICK_Y; button = $env:CLICK_BTN; clickCount = [int]$env:CLICK_COUNT } | ConvertTo-Json -Compress
`;
  return await psJson(script, {
    CLICK_X: String(Math.round(x)),
    CLICK_Y: String(Math.round(y)),
    CLICK_BTN: button,
    CLICK_COUNT: String(clickCount),
  });
}

export async function keyboardType({ text, useClipboard = true }) {
  const script = `
Add-Type -AssemblyName System.Windows.Forms
$txt = $env:TYPE_TEXT
if ($env:USE_CLIPBOARD -eq "true") {
    $prev = $null
    try { $prev = Get-Clipboard -Raw } catch {}
    Set-Clipboard -Value $txt
    Start-Sleep -Milliseconds 60
    [System.Windows.Forms.SendKeys]::SendWait("^v")
    Start-Sleep -Milliseconds 150
    if ($null -ne $prev) {
        try { Set-Clipboard -Value $prev } catch {}
    }
    @{ typed = $true; length = $txt.Length; method = "clipboard" } | ConvertTo-Json -Compress
} else {
    [System.Windows.Forms.SendKeys]::SendWait($txt)
    @{ typed = $true; length = $txt.Length; method = "sendkeys" } | ConvertTo-Json -Compress
}
`;
  return await psJson(script, {
    TYPE_TEXT: text,
    USE_CLIPBOARD: useClipboard ? 'true' : 'false',
  });
}

const WIN_VK_MAP = {
  ctrl: 0x11,
  control: 0x11,
  alt: 0x12,
  option: 0x12,
  shift: 0x10,
  win: 0x5b,
  cmd: 0x5b,
  command: 0x5b,
  meta: 0x5b,
  super: 0x5b,
  enter: 0x0d,
  return: 0x0d,
  tab: 0x09,
  space: 0x20,
  backspace: 0x08,
  delete: 0x2e,
  esc: 0x1b,
  escape: 0x1b,
  left: 0x25,
  up: 0x26,
  right: 0x27,
  down: 0x28,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  f1: 0x70,
  f2: 0x71,
  f3: 0x72,
  f4: 0x73,
  f5: 0x74,
  f6: 0x75,
  f7: 0x76,
  f8: 0x77,
  f9: 0x78,
  f10: 0x79,
  f11: 0x7a,
  f12: 0x7b,
};

function toWindowsVk(key) {
  const k = String(key).trim().toLowerCase();
  if (WIN_VK_MAP[k] !== undefined) return WIN_VK_MAP[k];
  if (/^[a-z0-9]$/.test(k)) return k.toUpperCase().charCodeAt(0);
  throw new Error(`Unsupported key name for Windows: "${key}"`);
}

export async function keyboardHotkey({ keys }) {
  const vks = keys.map(toWindowsVk);
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Threading;

public class WinKeys {
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    public static void Chord(byte[] keys) {
        foreach (byte k in keys) {
            keybd_event(k, 0, 0, UIntPtr.Zero);
            Thread.Sleep(20);
        }
        Thread.Sleep(30);
        for (int i = keys.Length - 1; i >= 0; i--) {
            keybd_event(keys[i], 0, 2, UIntPtr.Zero);
            Thread.Sleep(20);
        }
    }
}
"@
[byte[]]$arr = ($env:VK_LIST -split ",") | ForEach-Object { [byte][int]$_ }
[WinKeys]::Chord($arr)
@{ sent = $true; vkCodes = $arr } | ConvertTo-Json -Compress
`;
  await psJson(script, { VK_LIST: vks.join(',') });
  return { sent: true, keys };
}
