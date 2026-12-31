/**
 * What else the Windows machine is doing, asked without changing anything.
 *
 * One PowerShell script, handed over on stdin, so nothing in it (a Plex token)
 * is on a command line. Run here, or on the machine through an ssh alias.
 */
import { spawn } from "node:child_process";

export interface Probe {
  gpu: { name: string; driver: string; totalMb: number; usedMb: number; percent: number; watts: number; limitWatts: number; celsius: number } | null;
  /** Programs with memory on the card or using it. Null when Windows would not say. */
  programs: Array<{ pid: number; name: string; mb: number; percent: number }> | null;
  /** Process ids running ComfyUI's main.py. */
  comfy: number[];
  comfyRamMb: number | null;
  ram: { totalMb: number; freeMb: number } | null;
  /** `sessions` is null when Plex is running and would not say. */
  plex: { running: boolean; transcoding: boolean; sessions: number | null };
  qwen: boolean;
}

const SCRIPT = (token: string) => `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$out = @{ gpu = $null; programs = $null; comfy = @(); comfyRamMb = $null; ram = $null; plex = $null; qwen = $false }
$smi = & nvidia-smi --query-gpu=name,driver_version,memory.total,memory.used,utilization.gpu,power.draw,power.limit,temperature.gpu --format=csv,noheader,nounits | Select-Object -First 1
if ($smi) {
  $f = $smi.Split(',') | ForEach-Object { $_.Trim() }
  $out.gpu = @{ name = $f[0]; driver = $f[1]; totalMb = [double]$f[2]; usedMb = [double]$f[3]; percent = [double]$f[4]; watts = [double]$f[5]; limitWatts = [double]$f[6]; celsius = [double]$f[7] }
}
$counted = (Get-Counter -Counter '\\GPU Process Memory(*)\\Dedicated Usage','\\GPU Engine(*)\\Utilization Percentage').CounterSamples
if ($counted) {
  $mb = @{}; $pc = @{}
  foreach ($c in $counted) {
    if ($c.InstanceName -match 'pid_(\\d+)_') {
      $id = [int]$Matches[1]
      if ($c.Path -like '*dedicated usage') { $mb[$id] += $c.CookedValue / 1MB } else { $pc[$id] += $c.CookedValue }
    }
  }
  $out.programs = @(foreach ($id in (@($mb.Keys) + @($pc.Keys) | Sort-Object -Unique)) {
    if ($mb[$id] -gt 200 -or $pc[$id] -gt 3) {
      @{ pid = $id; name = [string](Get-Process -Id $id).ProcessName; mb = [math]::Round([double]$mb[$id]); percent = [math]::Round([double]$pc[$id], 1) }
    }
  })
}
$py = @(Get-CimInstance Win32_Process -Filter "Name like 'python%'" | Where-Object { $_.CommandLine -match 'main\\.py' })
$out.comfy = @($py | ForEach-Object { [int]$_.ProcessId })
if ($py) { $out.comfyRamMb = [math]::Round(($py | Measure-Object WorkingSetSize -Sum).Sum / 1MB) }
$os = Get-CimInstance Win32_OperatingSystem
if ($os) { $out.ram = @{ totalMb = [math]::Round($os.TotalVisibleMemorySize / 1024); freeMb = [math]::Round($os.FreePhysicalMemory / 1024) } }
$server = [bool](Get-Process 'Plex Media Server')
$sessions = $null
if ($server) {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri 'http://127.0.0.1:32400/status/sessions' -Headers @{ 'X-Plex-Token' = '${token}'; Accept = 'application/json' } -ErrorAction Stop
    $sessions = [int]($r.Content | ConvertFrom-Json).MediaContainer.size
  } catch { $sessions = $null }
}
$out.plex = @{ running = $server; transcoding = [bool](Get-Process 'Plex Transcoder'); sessions = $sessions }
$out.qwen = [bool](Get-Process 'llama-server')
$out | ConvertTo-Json -Depth 4 -Compress
`;

/** Null when the machine did not answer with something readable. */
export function probeMachine({ ssh, plexToken = "" }: { ssh?: string; plexToken?: string } = {}): Promise<Probe | null> {
  if (!/^[\w-]*$/.test(plexToken)) throw new Error("PLEX_TOKEN has characters a Plex token does not.");
  if (ssh !== undefined && !/^[\w][\w.@-]*$/.test(ssh)) throw new Error("--ssh takes an alias from your ssh config.");
  // No `$` or nested quote in this: it passes through cmd or PowerShell on the far side.
  const powershell = ["-NoProfile", "-NonInteractive", "-Command", ssh ? '"[Console]::In.ReadToEnd() | Invoke-Expression"' : "[Console]::In.ReadToEnd() | Invoke-Expression"];
  return new Promise((done) => {
    const child = ssh ? spawn("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ssh, "powershell", ...powershell]) : spawn("powershell", powershell);
    const timer = setTimeout(() => child.kill(), 30_000);
    let said = "";
    child.stdout.on("data", (chunk) => (said += chunk));
    child.stderr.resume();
    child.stdin.on("error", () => {});
    child.on("error", () => (clearTimeout(timer), done(null)));
    child.on("close", () => {
      clearTimeout(timer);
      done(readProbe(said));
    });
    child.stdin.end(SCRIPT(plexToken));
  });
}

export function readProbe(said: string): Probe | null {
  try {
    const probe = JSON.parse(said.slice(said.indexOf("{"))) as Probe;
    return probe && typeof probe === "object" && "programs" in probe && probe.plex ? probe : null;
  } catch {
    return null;
  }
}

/** Under these, a program is a desktop being a desktop. */
const BUSY_MB = 1000;
const BUSY_PERCENT = 10;
/** Windows drawing the screen. It can hold gigabytes doing nothing, so only its work counts. */
const DESKTOP = /^(dwm|explorer|csrss)$/i;

/**
 * Why a benchmark may not run, or may not go on. Empty means it may. Anything
 * that could not be found out counts against it.
 */
export function objections(probe: Probe | null): string[] {
  if (!probe) return ["Could not ask the machine what else it is doing."];
  const found: string[] = [];
  if (!probe.gpu) found.push("nvidia-smi did not answer, so the GPU's state is unknown.");
  if (probe.comfy.length === 0) found.push("No ComfyUI process was found, so its GPU use cannot be told from anything else's.");
  if (probe.plex.transcoding || (probe.plex.sessions ?? 0) > 0) found.push("Plex is streaming.");
  else if (probe.plex.running && probe.plex.sessions === null) found.push("Plex is running and would not say whether anyone is watching. Set PLEX_TOKEN.");
  if (!probe.programs) found.push("Windows did not say which programs are using the GPU.");
  for (const one of probe.programs ?? []) {
    if (probe.comfy.includes(one.pid) || (one.percent < BUSY_PERCENT && (one.mb < BUSY_MB || DESKTOP.test(one.name)))) continue;
    const who = /llama-server/i.test(one.name) ? "Qwen (llama-server)" : one.name || `Process ${one.pid}`;
    found.push(`${who} is using the GPU: ${one.mb} MB, ${one.percent}%.`);
  }
  return found;
}
