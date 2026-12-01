import { execFile } from 'node:child_process';

/**
 * win32 窗口前台化 + OS 级点击（零依赖：child_process → PowerShell P/Invoke）。
 *
 * 119 实证根因（2026-11-12，参考 C:/Users/<you>/_fb119_full.py）：Chrome 窗口非前台
 * （最小化/失活/锁屏会话）时 Chromium 静默丢弃所有合成输入事件（CDP Input 域、
 * Playwright mouse/keyboard 全部无效）→ 自动登录卡死。且 CDP 的 bringToFront
 * 无法还原最小化窗口，必须走 win32 三件套：
 *   ① IsIconic → ShowWindow(SW_RESTORE)
 *   ② AttachThreadInput 抢输入队列 → SetForegroundWindow
 *   ③ SetWindowPos TOPMOST→NOTOPMOST 抢显示
 * 全部脚本经 -EncodedCommand（UTF-16LE base64）传递，绕开 GBK 中文编码坑。
 */

export interface FrontResult {
  ok: boolean;
  /** 找到的 Chrome 主窗口句柄（0 = 未找到） */
  hwnd: number;
  /** 本次是否从最小化还原 */
  restored: boolean;
  /** 结束时 Chrome 是否已在前台 */
  foreground: boolean;
}

export interface UiClickResult {
  /** 是否找到「登录」按钮并完成 OS 点击 */
  clicked: boolean;
  x?: number;
  y?: number;
}

/** 执行 PowerShell 脚本（-EncodedCommand 免编码问题），返回 stdout */
function runPs(script: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    execFile(
      'powershell',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout))),
    );
  });
}

/** P/Invoke 依赖：EnumWindows 找 Chrome 主窗口 + 前台化三件套 + SendInput */
const PS_COMMON = `
$src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class W {
  public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT { public uint type; public MOUSEINPUT mi; }
  [DllImport("user32.dll")] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
  public static void OsClick(int ax, int ay) {
    var smx = GetSystemMetrics(0); var smy = GetSystemMetrics(1);
    var x = (int)((long)ax * 65535 / smx); var y = (int)((long)ay * 65535 / smy);
    const int MOVE = 0x0001, DOWN = 0x0002, UP = 0x0004, ABS = 0x8000;
    var arr = new INPUT[3];
    arr[0].type = 0; arr[0].mi = new MOUSEINPUT { dx = x, dy = y, dwFlags = MOVE | ABS };
    arr[1].type = 0; arr[1].mi = new MOUSEINPUT { dx = x, dy = y, dwFlags = DOWN | ABS };
    arr[2].type = 0; arr[2].mi = new MOUSEINPUT { dx = x, dy = y, dwFlags = UP | ABS };
    System.Threading.Thread.Sleep(60);
    SendInput(3, arr, Marshal.SizeOf(typeof(INPUT)));
  }
}
'@
Add-Type -TypeDefinition $src
# targetPid > 0 时只认采集专用 Chrome 进程的窗口（2026-11-15 本机实测坑：用户个人 Chrome
# 开着时，枚举序第一个 Chrome_WidgetWin_1 是个人浏览器的 → 前台化/OS 点击全打到错窗口，
# 采集页 hasFocus 永远 false，合成输入全废）
function Find-ChromeHwnd {
  param([uint32]$targetPid = 0)
  $found = New-Object System.Collections.ArrayList
  $cb = [W+EnumWindowsProc]{ param([IntPtr]$h, [IntPtr]$l)
    if ([W]::IsWindowVisible($h)) {
      $cls = New-Object System.Text.StringBuilder 256
      [void][W]::GetClassName($h, $cls, 256)
      if ($cls.ToString() -eq 'Chrome_WidgetWin_1') {
        if ($targetPid -gt 0) {
          $wp = [uint32]0
          [void][W]::GetWindowThreadProcessId($h, [ref]$wp)
          if ($wp -ne $targetPid) { return $true }
        }
        $r = New-Object W+RECT
        [void][W]::GetWindowRect($h, [ref]$r)
        if (($r.R - $r.L) -gt 700 -and ($r.B - $r.T) -gt 400) { [void]$found.Add($h) }
      }
    }
    return $true
  }
  [void][W]::EnumWindows($cb, [IntPtr]::Zero)
  return $found
}
`;

/** 按 pid 生成前台化脚本（pid=0 表示不过滤，兼容旧行为） */
const bringScript = (pid: number): string => `${PS_COMMON}}
$result = @{ ok = $false; hwnd = 0; restored = $false; foreground = $false }
$targetPid = ${pid ?? 0}
$found = Find-ChromeHwnd -targetPid $targetPid
if ($found.Count -gt 0) {
  $h = [IntPtr]$found[0]
  $result.hwnd = $h.ToInt64()
  if ([W]::IsIconic($h)) { [void][W]::ShowWindow($h, 9); Start-Sleep -Milliseconds 600; $result.restored = $true }
  $fg = [W]::GetForegroundWindow()
  if ($fg -ne $h) {
    $fgPidOut = [uint32]0
    $ftid = [W]::GetWindowThreadProcessId($fg, [ref]$fgPidOut)
    $cur = [W]::GetCurrentThreadId()
    [void][W]::AttachThreadInput($cur, $ftid, $true)
    [void][W]::SetForegroundWindow($h)
    [void][W]::AttachThreadInput($cur, $ftid, $false)
    Start-Sleep -Milliseconds 500
  }
  # TOPMOST 再 NOTOPMOST 抢显示（119 验证脚本同款）
  [void][W]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x0043)
  [void][W]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 0x0003)
  Start-Sleep -Milliseconds 300
  $result.foreground = ([W]::GetForegroundWindow() -eq $h)
  $result.ok = $true
}
ConvertTo-Json $result -Compress
`;

/**
 * UIA 定位 Chrome 窗口子树内「登录」按钮（Chrome 密码 bubble 是浏览器原生 UI，
 * 不在网页 DOM，CDP 够不着）→ SendInput OS 级点击。bubble 只在前台窗口显示，
 * 调用前先 ensureFront。找不到输出 CLICKED,false。
 */
const uiaScript = (pid: number): string => `${PS_COMMON}}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$targetPid = ${pid ?? 0}
$found = Find-ChromeHwnd -targetPid $targetPid
$hit = $false
if ($found.Count -gt 0) {
  $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$found[0])
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, '登录')
  $f = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
  foreach ($b in $f) {
    $r = $b.Current.BoundingRectangle
    if ($r.Width -gt 30 -and $r.Height -gt 15) {
      $cx = [int]($r.X + $r.Width / 2); $cy = [int]($r.Y + $r.Height / 2)
      [W]::OsClick($cx, $cy)
      Write-Output ("CLICKED,true," + $cx + "," + $cy)
      $hit = $true
      break
    }
  }
}
if (-not $hit) { Write-Output 'CLICKED,false' }
`;

/** win32 前台化 Chrome 主窗口（还原最小化 + 抢前台），返回执行结果。
 * opts.pid：采集专用 Chrome 主进程 pid —— 过滤窗口，防止本机/119 上有个人 Chrome 时打错窗口 */
export async function bringChromeToFront(opts: { pid?: number; timeoutMs?: number } = {}): Promise<FrontResult> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  try {
    const out = await runPs(bringScript(opts.pid ?? 0), timeoutMs);
    const line = out.split('\n').map((s) => s.trim()).find((s) => s.startsWith('{'));
    if (!line) return { ok: false, hwnd: 0, restored: false, foreground: false };
    const r = JSON.parse(line) as FrontResult;
    return { ok: !!r.ok, hwnd: Number(r.hwnd) || 0, restored: !!r.restored, foreground: !!r.foreground };
  } catch {
    return { ok: false, hwnd: 0, restored: false, foreground: false };
  }
}

/** UIA 找「登录」按钮（密码 bubble / 网页按钮均可命中）→ OS 级 SendInput 点击 */
export async function uiaClickLoginButton(opts: { pid?: number; timeoutMs?: number } = {}): Promise<UiClickResult> {
  const timeoutMs = opts.timeoutMs ?? 45_000;
  try {
    const out = await runPs(uiaScript(opts.pid ?? 0), timeoutMs);
    const line = out.split('\n').map((s) => s.trim()).find((s) => s.startsWith('CLICKED,'));
    if (!line) return { clicked: false };
    const parts = line.split(',');
    if (parts[1] !== 'true') return { clicked: false };
    return { clicked: true, x: Number(parts[2]), y: Number(parts[3]) };
  } catch {
    return { clicked: false };
  }
}
