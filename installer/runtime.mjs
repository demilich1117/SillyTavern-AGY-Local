import { randomBytes } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { connect } from 'node:net';
import { join, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { powershell } from './cli.mjs';
import { isTavern } from './files.mjs';

// Return only launch information that the installer can safely reproduce. Never
// forward a process command line to a shell or print arbitrary CLI arguments.
export function restartArgs(command, folder, port) {
    const match = /^\s*(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|([^\s"]+))(.*)$/i.exec(command);
    if (!match) return null;
    const file = match[1] || match[2];
    if (!/^(?:\.[\\/])?server\.js$/i.test(file)
        && (!win32.isAbsolute(file) || win32.relative(folder, file).toLowerCase() !== 'server.js')) return null;
    const args = match[3].trim().split(/\s+/).filter(Boolean);
    const flags = new Set();
    for (let i = 0; i < args.length; i++) {
        const item = args[i];
        const key = item.split('=')[0];
        if (flags.has(key)) return null;
        flags.add(key);
        if (/^--(?:browserLaunchEnabled|autorun)(?:=(?:true|false))?$/.test(item)) continue;
        if (/^--(?:listen|ssl)=false$/.test(item)) continue;
        if (item === '--port=' + port) continue;
        if (item === '--port' && args[i + 1] === String(port)) { i++; continue; }
        return null;
    }
    return ['server.js', ...args];
}

const scan = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$local = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$nodes = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match '^\s*(?:"[^"]+"|\S+)\s+(?:"[^"]*server\.js"|\S*server\.js)(?:\s|$)' })
$ports = @(Get-NetTCPConnection -State Listen)
$rows = foreach ($node in $nodes) {
    $sockets = @($ports | Where-Object { $_.OwningProcess -eq $node.ProcessId })
    $ours = $node.ExecutablePath -eq $env:AGY_SETUP_NODE -and $node.SessionId -eq (Get-Process -Id $PID).SessionId -and
        (Invoke-CimMethod -InputObject $node -MethodName GetOwnerSid).Sid -eq $local
    $trusted = $ours -and $node.CommandLine -match '^\s*(?:"[^"]+"|\S+)\s+(?:"[^"]*server\.js"|\S*server\.js)(?:\s+(?:--(?:browserLaunchEnabled|autorun|listen|ssl)(?:=(?:true|false))?|--port(?:=|\s+)\d{1,5}))*\s*$'
    [pscustomobject]@{
        pid = $node.ProcessId
        stamp = $node.CreationDate.ToUniversalTime().Ticks.ToString()
        command = if ($trusted) { $node.CommandLine } else { '' }
        customPort = $node.CommandLine -match '\s--(?:port|configPath|global)(?:=|\s|$)'
        listeners = @($sockets | ForEach-Object { [pscustomobject]@{ip=$_.LocalAddress; port=$_.LocalPort} })
    }
}
[pscustomobject]@{
    occupied = [bool]($ports | Where-Object { $_.LocalPort -eq [int]$env:AGY_SETUP_PORT })
    rows = @($rows)
} | ConvertTo-Json -Depth 5 -Compress
`;

const off = {state:'off'};
const manual = {state:'manual'};
export async function listening(port) {
    const checks = ['127.0.0.1','::1'].map(host => new Promise(resolve => {
        const socket = connect({port, host, timeout:1200});
        const finish = busy => { socket.destroy(); resolve(busy); };
        socket.once('connect', () => finish(true));
        socket.once('timeout', () => finish(true));
        socket.once('error', error => finish(!['ECONNREFUSED','EAFNOSUPPORT','EADDRNOTAVAIL'].includes(error.code)));
    }));
    return (await Promise.all(checks)).some(Boolean);
}

export function classify({rows, occupied}, folder, configured) {
    // An unbound server can be starting up. Don't race it or assume it is idle.
    if (rows.some(row => !row.listeners.length)) return manual;
    const candidates = [];
    for (const row of rows) {
        const port = row.listeners[0]?.port;
        const args = restartArgs(row.command, folder, port);
        const override = args?.some(arg => /^--port(?:=|$)/.test(arg));
        if (port !== configured && !override && !row.customPort && !row.listeners.some(item => item.port === configured)) continue;
        if (!args || !Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(row.pid)
            || !/^\d+$/.test(row.stamp) || row.listeners.some(item =>
                item.port !== port || !['127.0.0.1','::1'].includes(item.ip))) return manual;
        const host = row.listeners.find(item => item.ip === '127.0.0.1')?.ip ?? '::1';
        candidates.push({state:'running', pid:row.pid, stamp:row.stamp, host, port, args});
    }
    if (!candidates.length) return occupied ? manual : off;
    if (candidates.length !== 1 || (occupied && candidates[0].port !== configured)) return manual;
    return candidates[0];
}

export function inspect(folder, port) {
    if (process.platform !== 'win32' || !port) return {state:'unknown'};
    const result = powershell(scan, { AGY_SETUP_NODE:process.execPath, AGY_SETUP_PORT:String(port) }, 15000);
    if (result.status === 0) {
        try { return classify(JSON.parse(result.stdout), folder, port); } catch { /* unavailable */ }
    }
    return {state:'unknown'};
}

function matchesFile(server, name, expected) {
    return new Promise(resolve => {
        const req = get({ hostname:server.host, port:server.port, path:'/' + name, agent:false,
            signal:AbortSignal.timeout(2500) }, res => {
            if (res.statusCode !== 200 || Number(res.headers['content-length']) !== expected.length) {
                res.destroy();
                return resolve(false);
            }
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('error', () => resolve(false));
            res.on('end', () => resolve(Buffer.concat(chunks).equals(expected)));
        });
        req.on('error', () => resolve(false));
    });
}

// A second SillyTavern can have the same port, version and static files. Prove
// the selected public directory with a one-time challenge only after consent.
export async function proveFolder(folder, server) {
    if (!isTavern(folder) || !['127.0.0.1','::1'].includes(server.host)) return false;
    const name = 'agy-check-' + randomBytes(16).toString('hex') + '.txt';
    const path = join(folder, 'public', name);
    const expected = Buffer.from(randomBytes(32).toString('hex'));
    const fd = openSync(path, 'wx');
    try {
        try { writeFileSync(fd, expected); } finally { closeSync(fd); }
        return await matchesFile(server, name, expected);
    } finally { unlinkSync(path); }
}

// Recheck process ownership, start time and socket immediately before stopping.
// Ctrl+C is console-wide on Windows. Never send it to a shared terminal.
const shutdown = String.raw`
$ErrorActionPreference = 'Stop'
$serverId = [int]$env:AGY_SETUP_PID
$target = Get-Process -Id $serverId
$null = $target.Handle
$node = Get-CimInstance Win32_Process -Filter "ProcessId=$serverId"
if ($node.CreationDate.ToUniversalTime().Ticks.ToString() -ne $env:AGY_SETUP_STAMP -or
    $node.ExecutablePath -ne $env:AGY_SETUP_NODE -or
    (Invoke-CimMethod -InputObject $node -MethodName GetOwnerSid).Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { exit 2 }
$connections = @(Get-NetTCPConnection -OwningProcess $serverId)
$bound = @($connections | Where-Object State -eq Listen)
if (!$bound.Count -or ($bound | Where-Object { $_.LocalPort -ne [int]$env:AGY_SETUP_PORT -or $_.LocalAddress -notin '127.0.0.1','::1' })) { exit 2 }
if ($connections | Where-Object State -eq Established) { exit 3 }
if ($target.HasExited) { exit 2 }
if ($env:AGY_SETUP_FORCE -eq '1') {
    $target.Kill()
} else {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TavernConsole {
    [DllImport("kernel32.dll")] public static extern bool FreeConsole();
    [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint id);
    [DllImport("kernel32.dll")] public static extern uint GetConsoleProcessList(uint[] list, uint size);
    [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
    [DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint type, uint group);
}
'@
    $null = [TavernConsole]::FreeConsole()
    if (![TavernConsole]::AttachConsole($serverId)) { exit 4 }
    try {
        $members = New-Object uint32[] 8
        if ([TavernConsole]::GetConsoleProcessList($members, 8) -ne 2 -or
            $members -notcontains $serverId -or $members -notcontains $PID -or $target.HasExited) { exit 4 }
        if (![TavernConsole]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)) { exit 4 }
        if (![TavernConsole]::GenerateConsoleCtrlEvent(0, 0)) { exit 4 }
        Start-Sleep -Milliseconds 200
    } finally { $null = [TavernConsole]::FreeConsole() }
}
if (!$target.WaitForExit(6000)) { exit 4 }
exit 0
`;

export function stop(server, force) {
    const result = powershell(shutdown, {AGY_SETUP_PID:String(server.pid), AGY_SETUP_STAMP:server.stamp,
        AGY_SETUP_PORT:String(server.port), AGY_SETUP_NODE:process.execPath, AGY_SETUP_FORCE:force ? '1' : '0'}, 22000);
    if (result.status === 0) return 'closed';
    if (result.status === 3) return 'busy';
    if (result.status === 4 && !force) return 'manual';
    throw new Error('无法安全关闭所选酒馆。请确认酒馆状态后再试。');
}

export function sameServer(a, b) {
    return a.state === 'running' && b.state === 'running' && a.pid === b.pid && a.stamp === b.stamp
        && a.port === b.port && a.host === b.host && JSON.stringify(a.args) === JSON.stringify(b.args);
}

export async function start(folder, server, launch = powershell) {
    if (!isTavern(folder) || !lstatSync(join(folder,'server.js')).isFile()) throw new Error('酒馆目录已变化。');
    const args = restartArgs('node ' + server.args.join(' '), folder, server.port);
    if (!args || args.length !== server.args.length) throw new Error('不支持的启动参数。');
    // Keep the installer helper hidden, but leave the server's own console
    // visible for logs and Ctrl+C, just like a normal interactive launch.
    const launched = launch(`
        $ErrorActionPreference = 'Stop'
        $exe = $env:AGY_SETUP_NODE
        $dir = $env:AGY_SETUP_DIR
        $launch = $env:AGY_SETUP_ARGS
        $env:AGY_SETUP_NODE = $env:AGY_SETUP_DIR = $env:AGY_SETUP_ARGS = $null
        $env:NODE_ENV = 'production'
        $child = Start-Process -FilePath $exe -WorkingDirectory $dir -ArgumentList $launch -WindowStyle Normal -PassThru
        [Console]::Write($child.Id)
    `, {AGY_SETUP_NODE: process.execPath, AGY_SETUP_DIR: folder, AGY_SETUP_ARGS: args.join(' ')}, 15000);
    const pid = Number(launched.stdout);
    if (launched.status !== 0 || !Number.isSafeInteger(pid) || pid < 1) throw new Error('启动酒馆失败。');
    let manifest = 'scripts/extensions/third-party/agy-local/manifest.json';
    if (!lstatSync(join(folder,'public',manifest), {throwIfNoEntry:false})) manifest = 'robots.txt';
    const expected = readFileSync(join(folder,'public',manifest));
    const end = Date.now() + 45000;
    while (Date.now() < end) {
        await delay(500);
        if (!await matchesFile(server, manifest, expected)) continue;
        const live = inspect(folder, server.port);
        if (live.state === 'running' && live.pid === pid && live.port === server.port) return;
        break;
    }
    throw new Error('未能确认重启后的酒馆已就绪。');
}
