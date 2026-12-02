import { NextRequest, NextResponse } from 'next/server';
import { spawn } from 'child_process';
import path from 'path';

export const runtime = 'nodejs';

const DISCOVERY_BRIDGE_URL = 'http://127.0.0.1:17843';
const SIGNING_BRIDGE_URL = 'http://127.0.0.1:17844';

type BridgeProbe = {
  inUse: boolean;
  online: boolean;
  windowsStoreSigning?: boolean;
};

async function probeBridge(url: string): Promise<BridgeProbe> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetch(`${url}/health`, {
      cache: 'no-store',
      signal: controller.signal,
    });
    const health = await response.json().catch(() => null);
    return {
      inUse: true,
      online: Boolean(response.ok && health?.success && health.status === 'online'),
      windowsStoreSigning: health?.signing?.windowsStore === true,
    };
  } catch {
    return { inUse: false, online: false };
  } finally {
    clearTimeout(timeout);
  }
}

async function spawnDetached(
  command: string,
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function startDiscoveryBridge(workspaceRoot: string, bridgeScript: string): Promise<void> {
  await spawnDetached(process.execPath, [bridgeScript], workspaceRoot);
}

async function startSigningBridge(workspaceRoot: string, projectPath: string): Promise<void> {
  const candidates = [
    process.env.DOTNET_HOST_PATH,
    process.env.DOTNET_ROOT ? path.join(process.env.DOTNET_ROOT, 'dotnet.exe') : undefined,
    path.join(process.env.ProgramW6432 || 'C:\\Program Files', 'dotnet', 'dotnet.exe'),
    'dotnet',
  ].filter((value): value is string => Boolean(value));
  const tried = new Set<string>();

  for (const command of candidates) {
    if (tried.has(command)) continue;
    tried.add(command);
    try {
      await spawnDetached(command, [
        'run',
        '--project',
        projectPath,
        '--no-launch-profile',
      ], workspaceRoot, {
        ...process.env,
        DOTNET_ROLL_FORWARD: process.env.DOTNET_ROLL_FORWARD || 'Major',
      });
      return;
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  throw new Error('The .NET SDK was not found. Install .NET 8 SDK to start the Windows DSC signing bridge.');
}

async function stopExistingBridges(workspaceRoot: string, bridgeScript: string, projectPath: string): Promise<void> {
  const escapedScriptPath = bridgeScript.replace(/'/g, "''");
  const relativeScriptPath = path.relative(workspaceRoot, bridgeScript).split(path.sep).join('/');
  const escapedProjectPath = projectPath.replace(/'/g, "''");
  const signerDirectory = path.join(workspaceRoot, 'dsc-token-bridge').replace(/'/g, "''");
  const legacyExePath = path.join(workspaceRoot, 'dsc-token-bridge', 'SikkaDscBridge.exe').replace(/'/g, "''");
  const stopCommand = `$ErrorActionPreference = 'Stop'; try { $scriptPath = '${escapedScriptPath}'; $scriptRelativePath = '${relativeScriptPath}'; $projectPath = '${escapedProjectPath}'; $signerDirectory = '${signerDirectory}'; $legacyExePath = '${legacyExePath}'; $nodeProcesses = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -ieq 'node.exe' -and $_.CommandLine -and ($_.CommandLine.IndexOf($scriptPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf($scriptRelativePath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) }); foreach ($process in $nodeProcesses) { Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop }; $dotnetProcesses = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -ieq 'dotnet.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($projectPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }); foreach ($process in $dotnetProcesses) { Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop }; $signerProcesses = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -ieq 'DscTokenBridge.exe' -and $_.ExecutablePath -and $_.ExecutablePath.IndexOf($signerDirectory, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }); foreach ($process in $signerProcesses) { Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop }; $legacyProcesses = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -ieq 'SikkaDscBridge.exe' -and $_.ExecutablePath -and $_.ExecutablePath.Equals($legacyExePath, [System.StringComparison]::OrdinalIgnoreCase) }); foreach ($process in $legacyProcesses) { Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop }; exit 0 } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;

  await new Promise<void>((resolve, reject) => {
    const stop = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      stopCommand,
    ], { windowsHide: true, stdio: 'ignore' });
    stop.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error('Could not stop the existing DSC bridge processes.'));
    });
    stop.on('error', reject);
  });
}

async function waitForBridges(): Promise<boolean> {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const [discovery, signing] = await Promise.all([
      probeBridge(DISCOVERY_BRIDGE_URL),
      probeBridge(SIGNING_BRIDGE_URL),
    ]);
    if (discovery.online && signing.online && signing.windowsStoreSigning) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

export async function POST(request: NextRequest) {
  if (process.platform !== 'win32') {
    return NextResponse.json(
      { success: false, error: 'Automatic DSC bridge startup is available only on Windows.' },
      { status: 400 }
    );
  }

  const host = request.headers.get('host') || '';
  if (!/^((127\.0\.0\.1)|(localhost))(:\d+)?$/i.test(host)) {
    return NextResponse.json(
      { success: false, error: 'Bridge control is restricted to the local Sikka Account application.' },
      { status: 403 }
    );
  }

  const body = await request.json().catch(() => ({}));
  const action = body.action;
  if (action !== 'start' && action !== 'restart') {
    return NextResponse.json({ success: false, error: 'Invalid bridge action.' }, { status: 400 });
  }

  const workspaceRoot = process.cwd();
  const bridgeScript = path.join(workspaceRoot, 'dsc-bridge', 'windows-cert-bridge.js');
  const projectPath = path.join(workspaceRoot, 'dsc-token-bridge', 'DscTokenBridge.csproj');

  try {
    if (action === 'restart') {
      await stopExistingBridges(workspaceRoot, bridgeScript, projectPath);
    } else {
      const [discovery, signing] = await Promise.all([
        probeBridge(DISCOVERY_BRIDGE_URL),
        probeBridge(SIGNING_BRIDGE_URL),
      ]);
      if (discovery.inUse && !discovery.online) {
        return NextResponse.json(
          { success: false, error: 'Another service is already using discovery port 17843. Restart the DSC bridges to replace it.' },
          { status: 409 }
        );
      }
      if (signing.inUse && !(signing.online && signing.windowsStoreSigning)) {
        return NextResponse.json(
          { success: false, error: 'Another service is already using signing port 17844. Restart the DSC bridges to replace it.' },
          { status: 409 }
        );
      }
    }

    const [discovery, signing] = await Promise.all([
      probeBridge(DISCOVERY_BRIDGE_URL),
      probeBridge(SIGNING_BRIDGE_URL),
    ]);
    if (!discovery.online) {
      if (discovery.inUse) {
        return NextResponse.json(
          { success: false, error: 'Discovery port 17843 is occupied by a service that is not the Windows Certificate Store bridge.' },
          { status: 409 }
        );
      }
      await startDiscoveryBridge(workspaceRoot, bridgeScript);
    }
    if (!signing.online || !signing.windowsStoreSigning) {
      if (signing.inUse) {
        return NextResponse.json(
          { success: false, error: 'Signing port 17844 is occupied by a service that does not report Windows-store signing support.' },
          { status: 409 }
        );
      }
      await startSigningBridge(workspaceRoot, projectPath);
    }

    if (!await waitForBridges()) {
      return NextResponse.json(
        { success: false, error: 'The DSC bridges did not become ready. Check the Node.js and .NET bridge startup errors, then try again.' },
        { status: 503 }
      );
    }

    return NextResponse.json({
      success: true,
      message: action === 'restart'
        ? 'Windows certificate discovery and signing bridges restarted. Click Detect to load certificates.'
        : 'Windows certificate discovery and signing bridges are online. Click Detect to load certificates.',
    });
  } catch (error: any) {
    return NextResponse.json(
      { success: false, error: error?.message || 'Could not start the DSC bridges.' },
      { status: 500 }
    );
  }
}
