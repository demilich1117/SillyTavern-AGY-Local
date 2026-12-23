import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, createWriteStream, linkSync, lstatSync, mkdirSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { machine, tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { childEnv, findExecutable } from '../plugins/agy-local/driver.mjs';

// Same Windows release manifests and user install location as Google's installer.
// https://antigravity.google/cli/install.ps1 (no downloaded script is evaluated)
const manifests = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/';
const guide = 'https://antigravity.google/docs/getting-started/?tab=cli';
const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export function powershell(command, extra = {}, timeout = 0) {
    // A parent PowerShell 7 session may point Windows PowerShell 5 at incompatible modules.
    const env = { ...process.env, ...extra };
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
    env.PSModulePath = join(dirname(ps), 'Modules');
    return spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', command], {
        cwd: tmpdir(), encoding: 'utf8', windowsHide: true, timeout, env,
    });
}

export function verifyGoogle(file) {
    const check = powershell(String.raw`
        $ErrorActionPreference = 'Stop'
        $sig = Get-AuthenticodeSignature -LiteralPath $env:AGY_VERIFY_PATH
        if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '(^|, )CN=Google LLC(,|$)') { exit 1 }
        exit 0
    `, { AGY_VERIFY_PATH: file }, 60000);
    return check.status === 0;
}

export function detectCli() {
    try { return findExecutable(); } catch (error) {
        if (error.code === 'ACP_SPAWN') return null;
        throw new Error('找不到 AGY_LOCAL_EXECUTABLE 指定的程序。请修正或删除该用户变量，重新打开安装器。');
    }
}

function architecture() {
    const cpu = (process.env.PROCESSOR_ARCHITEW6432 || process.env.PROCESSOR_ARCHITECTURE || machine()).toLowerCase();
    if (cpu === 'amd64' || cpu === 'x86_64') return 'amd64';
    if (cpu === 'arm64' || cpu === 'aarch64') return 'arm64';
    throw new Error('自动安装 AGY 仅支持 Windows x64 或 ARM64。');
}

async function get(request, url, timeout) {
    try {
        const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(timeout) });
        if (response.ok) return response;
    } catch { /* Point users to the official installer if HTTPS is unavailable. */ }
    throw new Error('无法从 Google 下载 AGY。请检查网络，或按官方说明安装后重试。\n' + guide);
}

export async function downloadCli({ base = process.env.LOCALAPPDATA, arch = architecture(), request = fetch,
    verify = verifyGoogle, log = console.log } = {}) {
    if (!base || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(base))) {
        throw new Error('无法确定当前用户的本地应用目录。请先按官方说明安装 AGY。\n' + guide);
    }
    const bin = join(base, 'agy', 'bin');
    const exe = join(bin, 'agy.exe');
    for (const path of [join(base, 'agy'), bin]) {
        if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
            throw new Error('AGY 安装位置是目录链接，请使用官方安装程序。');
        }
    }
    if (lstatSync(exe, { throwIfNoEntry: false })) throw new Error('目标位置已有 agy.exe，已停止以免覆盖。');
    const response = await get(request, manifests + 'windows_' + arch + '.json', 30000);
    const { version, url, sha512 } = await response.json().catch(() => ({})) || {};
    const platformPath = arch === 'amd64' ? 'windows-x64/cli_windows_x64.exe' : 'windows-arm/cli_windows_arm64.exe';
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) || typeof url !== 'string' ||
        !/^https:\/\/storage\.googleapis\.com\/antigravity-public\/antigravity-cli\/[\d.-]+\/windows-[\w-]+\/[\w-]+\.exe$/.test(url) ||
        !url.endsWith('/' + platformPath) || typeof sha512 !== 'string' || !/^[0-9a-f]{128}$/i.test(sha512)) {
        throw new Error('Google 版本信息不符合预期，已停止。请按官方说明手动安装。\n' + guide);
    }
    log('正在从 Google 下载 AGY CLI ' + version + '，可能需要几分钟…');
    const file = await get(request, url, 600000);
    mkdirSync(bin, { recursive: true });
    const staging = mkdtempSync(join(bin, '.install-'));
    const temp = join(staging, 'agy.exe');
    try {
        const hash = createHash('sha512');
        let size = 0, next = 50;
        await pipeline(file.body, async function* (data) {
            for await (const chunk of data) {
                size += chunk.length;
                if (size > 512 * 1024 * 1024) throw new Error('AGY 下载大小异常，已停止。');
                if (size >= next * 1024 * 1024) {
                    log('已下载 ' + next + ' MiB…');
                    next += 50;
                }
                hash.update(chunk);
                yield chunk;
            }
        }, createWriteStream(temp, { flags: 'wx' }));
        if (!size || hash.digest('hex') !== sha512.toLowerCase()) throw new Error('AGY 下载校验失败，请检查网络后重试。');
        log('正在检查 Google LLC 的 Windows 数字签名…');
        if (!verify(temp)) throw new Error('无法确认 AGY 的 Google 数字签名，未安装。请检查网络和系统时间。');
        // Prefer atomic publication. Some Windows volumes disallow hard links.
        // Both paths refuse to overwrite an existing or concurrently installed CLI.
        try { linkSync(temp, exe); } catch (error) {
            if (!['EPERM', 'ENOTSUP', 'EACCES'].includes(error.code)) throw error;
            copyFileSync(temp, exe, constants.COPYFILE_EXCL);
        }
        return exe;
    } finally {
        if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
        rmdirSync(staging);
    }
}

function runCli(exe, args, interactive = false) {
    const env = childEnv(exe);
    if (args[0] === 'install') env.PATH = process.env.PATH;
    return spawnSync(exe, args, {
        cwd: tmpdir(), env, shell: false, windowsHide: true, encoding: 'utf8',
        stdio: interactive ? 'inherit' : ['ignore', 'pipe', args[0] === 'help' ? 'pipe' : 'ignore'],
        timeout: interactive ? 0 : 30000,
    });
}

export async function prepareCli(executable, { download = downloadCli, run = runCli, log = console.log } = {}) {
    const exe = executable || await download({log});
    const version = run(exe, ['--version']);
    if (version.status !== 0) throw new Error('无法启动 AGY。请确认 agy --version 能正常显示版本号。');
    const acp = run(exe, ['help', 'acp']);
    const flags = (acp.stdout || '') + (acp.stderr || '');
    if (acp.status !== 0 || !flags.includes('--stdio') || !flags.includes('--app-data-dir')) {
        throw new Error('这个 AGY 版本缺少所需的 ACP 功能，请按官方说明更新后重试。\n' + guide);
    }
    log('AGY CLI 已就绪 ' + (version.stdout?.match(/\d+\.\d+\.\d+/)?.[0] ?? ''));
    if (!executable && run(exe, ['install', '--skip-aliases']).status !== 0) {
        log('未能自动配置命令行 PATH。插件仍可直接使用官方安装位置。');
    }
    const status = () => run(exe, ['login', '--status']).status;
    const current = status();
    if (current === 1) {
        log('请在浏览器里完成 Google 登录，完成后回到此窗口。');
        if (run(exe, ['login'], true).status !== 0 || status() !== 0) {
            throw new Error('登录尚未完成。可重新双击安装，或先在 PowerShell 输入 agy login。');
        }
    } else if (current !== 0) {
        throw new Error('无法确认登录状态，请在 PowerShell 输入 agy login --status 检查 CLI 版本和登录。');
    }
    log('AGY 已登录。');
}
