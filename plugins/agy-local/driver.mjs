import { spawn as spawnChild } from 'node:child_process';
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { guardProgram, KokBridge } from './mcp.mjs';

const agent = 'agy-local-text';
const appData = 'agy-local-acp';
const maxFrame = 8 * 1024 * 1024;
const usageKeys = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens',
    'thoughtTokens', 'totalTokens'];

// Only fixed error codes cross the driver boundary. Never surface CLI messages or stderr.
function fault(code) {
    return Object.assign(new Error(code), { code });
}

function validExecutable(file, windows = process.platform === 'win32') {
    return typeof file === 'string' && (windows ? /^[a-z]:[\\/].+\.exe$/i.test(file) : posix.isAbsolute(file));
}

// Both ACP and usage resolve the same absolute path. Never search relative PATH
// entries or pass a bare executable name to Windows' current-directory lookup.
export function findExecutable({ env = process.env, home = homedir(), windows = process.platform === 'win32',
    isFile = file => statSync(file, { throwIfNoEntry: false })?.isFile() } = {}) {
    const paths = windows ? win32 : posix;
    const explicit = env.AGY_LOCAL_EXECUTABLE?.trim();
    const dirs = [paths.join(home, '.local', 'bin'), ...(env.PATH ?? env.Path ?? '').split(paths.delimiter)];
    // Newly installed CLI may not appear on PATH until Explorer restarts.
    if (windows && env.LOCALAPPDATA && /^[a-z]:[\\/]/i.test(env.LOCALAPPDATA)) {
        dirs.push(paths.join(env.LOCALAPPDATA, 'agy', 'bin'));
    }
    const candidates = explicit ? [explicit] : dirs
        .map(dir => dir.trim().replace(/^"(.*)"$/, '$1'))
        .filter(dir => paths.isAbsolute(dir))
        .map(dir => paths.join(dir, windows ? 'agy.exe' : 'agy'));
    for (const file of candidates) {
        if (!validExecutable(file, windows)) continue;
        try {
            if (isFile(file)) return file;
        } catch { /* An unreadable PATH entry must not block other locations. */ }
    }
    throw fault(explicit ? 'ACP_EXECUTABLE' : 'ACP_SPAWN');
}

export function childEnv(executable = findExecutable()) {
    const env = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
    for (const k of ['SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'HOME',
        'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
        'USERNAME', 'USER', 'LANG', 'LC_ALL', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']) {
        if (process.env[k]) env[k] = process.env[k];
    }
    env.PATH = process.platform === 'win32'
        ? [dirname(process.execPath), dirname(executable), join(env.SystemRoot || 'C:\\Windows', 'System32')].join(';')
        : [dirname(process.execPath), dirname(executable), '/usr/bin', '/bin'].join(':');
    return env;
}

function writeGuards(root, kok) {
    const agents = join(root, '.agents');
    mkdirSync(join(agents, 'agents'), { recursive: true, mode: 0o700 });
    const write = (file, data) => writeFileSync(join(agents, file), data, { mode: 0o600, flag: 'wx' });
    write('agents/' + agent + '.md', [
        '---', 'name: ' + agent, 'description: Local text conversation', 'mainAgent: true',
        'excludeDefaultComponents: true', 'tools: []', '---', '',
        kok ? 'Only use the requested koklocal MCP tools. Their full argument schemas are in the prompt. Never access files or run commands.'
            : 'Reply in plain text only. Do not use tools.', '',
    ].join('\n'));
    write('deny.mjs', guardProgram(kok));
    const hook = join(agents, 'deny.mjs');
    // The ACP host sets hook cwd to the hooks.json directory. Use an absolute file name.
    const command = 'node ' + JSON.stringify(hook);
    write('hooks.json', JSON.stringify({
        'agy-local': { enabled: true, PreToolUse: [{ matcher: '.*', hooks: [
            { type: 'command', command, timeout: 5 },
        ] }] },
    }));
}

function permissions(params) {
    const reject = Array.isArray(params?.options)
        && params.options.find(item => item?.kind === 'reject_once' && typeof item.optionId === 'string');
    return { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } };
}

function statusError(reason) {
    switch (reason) {
        case 'max_tokens': return fault('ACP_MAX_TOKENS');
        case 'cancelled': return fault('ACP_CANCELLED');
        case 'refusal': return fault('ACP_REFUSAL');
        default: return fault('ACP_INCOMPLETE');
    }
}

function waitForExit(child, ms) {
    if (!child.pid || child.exitCode != null || child.signalCode != null) return Promise.resolve(true);
    return new Promise(done => {
        const finish = () => {
            clearTimeout(timer);
            child.off('exit', finish);
            done(child.exitCode != null || child.signalCode != null);
        };
        const timer = setTimeout(finish, ms);
        child.once('exit', finish);
    });
}

// Only terminate the child this session launched. On Windows the CLI may own a worker.
async function stopChild(child) {
    if (!child) return;
    child.stdin?.end();
    if (await waitForExit(child, 450)) return;
    if (process.platform === 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
        const killer = spawnChild(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
            ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore', timeout: 2000 });
        killer.on('error', () => {});
        if (await waitForExit(child, 800)) return;
    }
    child.kill('SIGKILL');
    await waitForExit(child, 800);
}

// A process owns one conversation. Requests in a conversation are always serialized.
class Session {
    seq = 0;
    buffer = '';
    id = '';
    pending = null;
    closing = null;

    constructor(options, onClosed) {
        this.options = options;
        this.onClosed = onClosed;
    }

    get isAlive() {
        const child = this.child;
        return Boolean(this.id && !this.closing && this.pending?.method !== 'session/close' &&
            child && child.exitCode == null && child.signalCode == null && !child.killed &&
            child.stdin.writable && child.stdout.readable && (!this.bridge || this.bridge.isAlive));
    }

    async start(model, signal, kok) {
        if (signal?.aborted) throw fault('ACP_CANCELLED');
        const { executable = findExecutable(), spawn } = this.options;
        const servers = [];
        try {
            this.root = mkdtempSync(join(resolve(tmpdir()), 'agy-local-'));
            writeGuards(this.root, kok);
            if (kok) {
                this.bridge = new KokBridge(kok, error => this.shutdown(error));
                servers.push(await this.bridge.open(this.root));
                if (signal?.aborted || this.closing) throw fault('ACP_CANCELLED');
            }
            this.child = spawn(executable, [
                'acp', '--stdio', '--sandbox', '--agent', agent, '--app-data-dir', appData,
                '--disable-telemetry', '--include-default-customizations=false',
            ], {
                shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
                cwd: this.root, env: childEnv(executable),
            });
        } catch (err) {
            if (err.code === 'ACP_CANCELLED' || err.code === 'ACP_KOK_SETUP') throw err;
            throw fault('ACP_SPAWN');
        }
        const child = this.child;
        child.on('error', () => this.shutdown(fault('ACP_SPAWN')));
        child.once('exit', () => this.shutdown(fault('ACP_EXIT')));
        child.stdin.on('error', () => this.shutdown(fault('ACP_EXIT')));
        child.stdout.on('error', () => this.shutdown(fault('ACP_EXIT')));
        child.stdout.once('end', () => this.shutdown(fault('ACP_EXIT')));
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => this.receive(chunk));
        const hello = await this.request('initialize', {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: { name: 'agy-local', version: '1.6.2' },
        }, signal);
        if (hello?.protocolVersion !== 1) throw fault('ACP_PROTOCOL');
        const session = await this.request('session/new', { cwd: this.root, mcpServers: servers }, signal);
        await this.bridge?.ready(signal);
        if (typeof session?.sessionId !== 'string' || !session.sessionId.trim()
            || (session.models?.availableModels != null && !Array.isArray(session.models.availableModels))) {
            throw fault('ACP_PROTOCOL');
        }
        this.id = session.sessionId;
        const models = [];
        const seen = new Set();
        for (const item of session.models?.availableModels ?? []) {
            const id = item?.modelId;
            if (typeof id !== 'string' || !id.trim() || seen.has(id)) continue;
            seen.add(id);
            models.push({ id, name: typeof item.name === 'string' && item.name.trim() ? item.name : id });
        }
        let currentModel = typeof session.models?.currentModelId === 'string' ? session.models.currentModelId : '';
        if (model && model !== currentModel) {
            if (models.length && !models.some(m => m.id === model)) throw fault('ACP_MODEL');
            await this.request('session/set_model', { sessionId: this.id, modelId: model }, signal);
            currentModel = model;
        }
        if (signal?.aborted) throw fault('ACP_CANCELLED');
        if (!this.isAlive) throw fault('ACP_EXIT');
        return { id: this.id, models, currentModel };
    }

    write(frame) {
        try {
            this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
        } catch {
            this.shutdown(fault('ACP_EXIT'));
        }
    }

    receive(chunk) {
        if (this.closing) return;
        this.buffer += chunk;
        try {
            while (!this.closing) {
                const index = this.buffer.indexOf('\n');
                if (index > maxFrame || (index < 0 && this.buffer.length > maxFrame)) throw fault('ACP_PROTOCOL');
                if (index < 0) return;
                const line = this.buffer.slice(0, index).trim();
                this.buffer = this.buffer.slice(index + 1);
                if (line) this.handle(JSON.parse(line));
            }
        } catch {
            this.shutdown(fault('ACP_PROTOCOL'));
        }
    }

    handle({ jsonrpc, id, method, params, result, error }) {
        if (jsonrpc !== '2.0') throw fault('ACP_PROTOCOL');
        if (method && id != null) {
            if (method === 'session/request_permission') this.write({ id, result: permissions(params) });
            else this.write({ id, error: { code: -32601, message: 'Disabled' } });
            return;
        }
        const pending = this.pending;
        if (!pending) return;
        if (method) {
            if (method !== 'session/update' || !pending.stream || params?.sessionId !== this.id) return;
            const update = params.update;
            if (update?.sessionUpdate !== 'agent_message_chunk') return;
            const content = update.content;
            if (content?.type === 'text' && typeof content.text === 'string' && content.text) {
                pending.stream(content.text);
            }
            return;
        }
        if (pending.id !== id) return;
        if (error) {
            const code = error.code === -32000 ? 'ACP_AUTH_REQUIRED'
                : pending.method === 'session/set_model' ? 'ACP_MODEL' : 'ACP_RPC';
            pending.finish(fault(code));
        } else if (result === undefined) pending.finish(fault('ACP_PROTOCOL'));
        else pending.finish(null, result);
    }

    request(method, params, signal, stream, timeout) {
        if (this.closing) throw fault('ACP_SESSION_LOST');
        if (this.pending) throw fault('ACP_BUSY');
        if (signal?.aborted) throw fault('ACP_CANCELLED');
        const id = ++this.seq;
        return new Promise((accept, reject) => {
            const cancel = () => this.shutdown(fault('ACP_CANCELLED'));
            const timer = setTimeout(() => this.shutdown(fault('ACP_TIMEOUT')), timeout ?? this.options.requestTimeoutMs);
            const finish = (err, value) => {
                this.pending = null;
                clearTimeout(timer);
                signal?.removeEventListener('abort', cancel);
                if (err) reject(err);
                else accept(value);
            };
            this.pending = { id, method, stream, finish };
            signal?.addEventListener('abort', cancel, { once: true });
            this.write({ id, method, params });
        });
    }

    async prompt(text, signal, onText, material) {
        if (this.pending) throw fault('ACP_BUSY');
        this.bridge?.begin(material, signal);
        let output = '';
        const result = await this.request('session/prompt', {
            sessionId: this.id, prompt: [{ type: 'text', text }],
        }, signal, delta => {
            // Discard progress reports before READ and acknowledgments after EMIT.
            if (this.bridge && !this.bridge.acceptsText) return;
            if (output.length + delta.length > maxFrame) throw fault('ACP_PROTOCOL');
            output += delta;
            onText?.(delta);
        }, this.options.promptTimeoutMs);
        const usage = {};
        for (const key of usageKeys) {
            const count = result?.usage?.[key];
            if (Number.isSafeInteger(count) && count >= 0) usage[key] = count;
        }
        const hasUsage = Object.keys(usage).length > 0;
        try {
            if (signal?.aborted) throw fault('ACP_CANCELLED');
            if (result?.stopReason !== 'end_turn') throw statusError(result?.stopReason);
            const calls = this.bridge?.finish();
            if (!output.trim() && !calls?.receipt) throw fault('ACP_EMPTY');
            if (/^\s*⚠\s*failed to construct executor:/i.test(output)) throw fault('ACP_RPC');
            return { text: output, stopReason: 'end_turn', ...calls, ...(hasUsage ? { usage } : {}) };
        } catch (error) {
            if (hasUsage) error.usage = usage;
            throw error;
        }
    }

    shutdown(error = fault('ACP_CANCELLED')) {
        if (this.closing) return this.closing;
        this.bridge?.close();
        const cancel = this.pending?.method === 'session/prompt';
        this.closing = Promise.resolve().then(async () => {
            if (cancel && this.child?.stdin?.writable) {
                this.write({ method: 'session/cancel', params: { sessionId: this.id } });
            }
            await stopChild(this.child);
        }).catch(() => {}).finally(async () => {
            if (this.root) await rm(this.root, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
            this.onClosed(this);
        });
        this.pending?.finish(error);
        this.buffer = '';
        return this.closing;
    }

    async close() {
        if (!this.closing && this.id && !this.pending) {
            // Older CLI versions may lack session/close. Always terminate the private process.
            try { await this.request('session/close', { sessionId: this.id }, null, null, 1000); } catch {}
        }
        await this.shutdown();
    }
}

export class AcpDriver {
    #sessions = new Set();
    #disposed = false;
    #options;

    constructor({ executable, spawn = spawnChild,
        requestTimeoutMs = 60_000, promptTimeoutMs = 600_000 } = {}) {
        if (executable !== undefined && !validExecutable(executable)) {
            throw fault('ACP_EXECUTABLE');
        }
        this.#options = { executable, spawn, requestTimeoutMs, promptTimeoutMs };
    }

    async open({ model, signal, kok } = {}) {
        if (this.#disposed) throw fault('ACP_DISPOSED');
        if (model != null && typeof model !== 'string') throw fault('ACP_MODEL');
        const session = new Session(this.#options, item => this.#sessions.delete(item));
        this.#sessions.add(session);
        try {
            const info = await session.start(model, signal, kok);
            if ([...this.#sessions].some(s => s !== session && s.id === info.id)) throw fault('ACP_PROTOCOL');
            return info;
        } catch (error) {
            await session.shutdown();
            throw error;
        }
    }

    #find(id) {
        return [...this.#sessions].find(s => id && s.id === id);
    }

    isAlive(id) {
        return !this.#disposed && this.#find(id)?.isAlive === true;
    }

    async send(id, text, { signal, onText, material } = {}) {
        const session = this.#find(id);
        if (this.#disposed || !session?.isAlive) throw fault('ACP_SESSION_LOST');
        if (session.pending) throw fault('ACP_BUSY');
        if (typeof text !== 'string' || !text.trim()) throw fault('ACP_INPUT');
        try {
            return await session.prompt(text, signal, onText, material);
        } catch (error) {
            await session.shutdown();
            throw error;
        }
    }

    async close(id) {
        await this.#find(id)?.close();
    }

    async dispose() {
        this.#disposed = true;
        await Promise.all([...this.#sessions].map(s => s.close()));
    }
}
