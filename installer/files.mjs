import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { enableServerPlugins } from './config.mjs';
import { payload } from './payload.mjs';

const server = 'plugins/agy-local/index.mjs';
const manifest = 'public/scripts/extensions/third-party/agy-local/manifest.json';
const config = 'config.yaml';
const stat = path => fs.lstatSync(path, { throwIfNoEntry: false });
const local = root => typeof root === 'string' && isAbsolute(root)
    && (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(root));

// Check each component before descending. Only the write phase may create directories.
function directory(path, created) {
    const parent = dirname(path);
    if (parent !== path && !directory(parent, created)) return false;
    const entry = stat(path);
    if (entry?.isDirectory()) return true;
    if (entry) throw new Error('安装路径包含链接或同名文件，请使用实际文件夹。');
    if (!created) return false;
    fs.mkdirSync(path);
    created.push(path);
    return true;
}

function read(path) {
    if (!directory(dirname(path))) return;
    const entry = stat(path);
    if (!entry) return;
    if (!entry.isFile() || entry.nlink !== 1) throw new Error('安装文件不能是链接或文件夹。');
    return fs.readFileSync(path);
}

export function isTavern(target) {
    if (!local(target)) return false;
    try {
        const root = resolve(target);
        return directory(join(root, 'public/scripts')) && stat(join(root, 'server.js'))?.isFile() === true
            && JSON.parse(read(join(root, 'package.json'))).name === 'sillytavern';
    } catch { return false; }
}

function pluginVersion(bytes) {
    let info;
    try { info = JSON.parse(bytes); } catch { return; }
    if (info?.display_name === 'AGY 本机对话 · ACP' && info.js === 'index.js' && info.css === 'style.css'
        && typeof info.version === 'string' && /^\d+\.\d+\.\d+$/.test(info.version)) return info.version;
}

const hasServerId = bytes => /export\s+const\s+info\s*=\s*\{\s*id:\s*['"]agy-local['"]/.test(bytes);
const same = (a, b) => a === b || Boolean(a && b && a.equals(b));

// Keep old bytes in memory only. Replace each file atomically, config.yaml always last.
function replace(path, bytes) {
    const temp = path + '.agy-' + randomUUID() + '.tmp';
    const fd = fs.openSync(temp, 'wx', stat(path)?.mode ?? 0o644);
    try {
        try { fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); }
        fs.renameSync(temp, path);
    } catch (error) {
        fs.unlinkSync(temp);
        throw error;
    }
}

function deploy(files) {
    const created = [], written = [];
    try {
        for (const file of files) {
            const { path, before, after } = file;
            if (!same(read(path), before)) throw new Error('检查期间文件已变化，请重新运行安装器。');
            if (same(before, after)) continue;
            directory(dirname(path), created);
            replace(path, after);
            written.push(file);
        }
    } catch (error) {
        let restored = true;
        for (const { path, before, after } of written.reverse()) {
            try {
                if (!same(read(path), after)) { restored = false; continue; }
                if (before) replace(path, before);
                else fs.unlinkSync(path);
            } catch { restored = false; }
        }
        for (const dir of created.reverse()) {
            try { fs.rmdirSync(dir); } catch { /* Never remove other files. */ }
        }
        if (!restored) throw Object.assign(new Error('文件被占用或已变化，部分文件无法恢复。请关闭酒馆，检查后重新安装。'), { incomplete:true });
        if (error.code) throw new Error('安装失败，已撤销本次写入。请关闭酒馆并检查目录权限和可用空间。');
        throw error;
    }
}

export function planInstall(source, target) {
    if (!isTavern(target)) throw new Error('请选择本机包含 Start.bat 和 server.js 的酒馆根目录，避免使用目录链接。');
    if (!local(source) || !relative(source, target)) throw new Error('请将安装包解压到酒馆以外的独立文件夹后再运行。');
    const path = join(target, config);
    const before = read(path);
    if (!before) throw new Error('未找到 config.yaml。请先正常启动一次酒馆，关闭后重新安装。');
    const after = enableServerPlugins(before);
    const configured = before.toString('utf8').replace(/^\uFEFF/, '').match(/^port[ \t]*:[ \t]*([^#\r\n]*)/m);
    const port = configured ? Number(configured[1].trim().replace(/^(['"])(\d+)\1$/, '$2')) : 8000;
    const entry = join(target, 'server.js');
    const originalEntry = read(entry);
    const files = payload.map(name => {
        const path = join(target, name);
        const after = read(join(source, name));
        if (!after?.length) throw new Error('安装包缺少 ' + name + '，请完整解压安装包。');
        return { name, path, before: read(path), after };
    });
    const front = files.find(item => item.name === manifest);
    const back = files.find(item => item.name === server);
    const version = pluginVersion(front.after);
    if (!version || !hasServerId(back.after)) throw new Error('无法识别 AGY Local 安装包，请重新下载。');
    for (const [marker, identify] of [[front, pluginVersion], [back, hasServerId]]) {
        if (files.some(f => f.before && dirname(f.path) === dirname(marker.path)) && !identify(marker.before)) {
            throw new Error('已有同名文件，无法确认为 AGY Local，已停止覆盖。请先检查 ' + dirname(marker.name));
        }
    }
    return {
        version,
        port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
        canRestart() {
            if (!isTavern(target) || !same(read(entry), originalEntry)) return false;
            const bytes = read(path);
            return same(bytes, before) || same(bytes, after);
        },
        changed: files.filter(f => !same(f.before, f.after)).length,
        configChanged: !same(before, after),
        apply() {
            if (!isTavern(target)) throw new Error('酒馆目录已变化，请重新选择。');
            if (!same(read(entry), originalEntry)) throw new Error('检查期间 server.js 已变化，请重新运行安装器。');
            if (!same(read(path), before)) throw new Error('检查期间 config.yaml 已变化，请重新运行安装器。');
            deploy([...files, { path, before, after }]);
        },
    };
}
