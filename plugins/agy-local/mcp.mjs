import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateReceipt } from './kok.mjs';

const READ = 'kok_read_input';
const EMIT = 'kok_emit_answer';
const SERVER = 'koklocal';
const relay = fileURLToPath(new URL('./relay.mjs', import.meta.url));
const nonce = () => randomBytes(32).toString('hex');
const fail = (code, reason) => Object.assign(new Error(code), { code, reason });
const result = (text, isError = false) => ({ content: [{ type:'text', text }], isError });
const schema = properties => ({ type:'object', properties, required:Object.keys(properties), additionalProperties:false });
const string = { type:'string' };

// Neither descriptions nor executable/argument values are accepted from ST.
function catalog({input, output, immersion}) {
    const tools = [];
    if (input) tools.push({
        name:READ, description:'Read the current user input once using the exact request_id in this turn.',
        inputSchema:schema({request_id:{ ...string, pattern:'^[0-9a-f]{32}$' }}),
    });
    if (output) tools.push({
        name:EMIT, description:'Deliver the final answer once, then end the turn. Preserve the requested formatting.',
        inputSchema:schema(immersion ? { status:{ ...string, enum:['completed','partial','unable'] }, content:string }
            : {content:string}),
    });
    return tools;
}

// Generated per workspace. AGY 1.6.2 invokes session MCPs through this exact
// dispatcher. Unknown event shapes, eager aliases and all other tools deny.
export function guardProgram(plan) {
    const names = plan ? catalog(plan).map(t => t.name) : [];
    return [
        "import { readFileSync } from 'node:fs';",
        "let decision = 'deny';",
        "try {",
        "  const t = JSON.parse(readFileSync(0, 'utf8')).toolCall;",
        "  if (t?.name === 'call_mcp_tool' && t.args?.ServerName === '" + SERVER + "' &&",
        "      " + JSON.stringify(names) + ".includes(t.args.ToolName)) decision = 'auto_approve';",
        "} catch {}",
        "process.stdout.write(JSON.stringify({ decision }) + '\\n');",
    ].join('\n');
}

// Per-session private stdio bridge. Only the current prompt can supply data or
// receive a submission. No authority is derived from the model's final text.
export class KokBridge {
    #nonce = nonce();
    #sockets = new Set();
    #listed = new Set();
    #onFatal;
    #turn;
    #server;
    #tools;
    #immersion;
    #ready;
    #wake;

    constructor(plan, onFatal) {
        this.#tools = catalog(plan);
        if (!this.#tools.length) throw fail('ACP_KOK_SETUP');
        this.#onFatal = onFatal;
        this.#immersion = Boolean(plan.immersion);
        this.#ready = new Promise(resolve => { this.#wake = resolve; });
    }
    async open(root) {
        const path = process.platform === 'win32' ? '\\\\.\\pipe\\agy-kok-' + nonce() : join(root,'kok.sock');
        this.#server = createServer(socket => this.#connect(socket));
        this.#server.maxConnections = 4;
        await new Promise((resolve, reject) => {
            this.#server.on('error', () => reject(fail('ACP_KOK_SETUP')));
            this.#server.listen({path, exclusive:true}, resolve);
        });
        return { name:SERVER, command:process.execPath, args:[relay],
            env:[{ name:'KOK_PIPE', value:path }, { name:'KOK_NONCE', value:this.#nonce }] };
    }
    #connect(socket) {
        this.#sockets.add(socket);
        socket.setEncoding('utf8');
        socket.setTimeout(5000, () => socket.destroy());
        socket.on('error', () => socket.destroy());
        // Only a relay which authenticated and fetched this catalog is evidence
        // of a working session. Ignore disconnects from unrelated pipe clients.
        const disconnected = () => {
            if (!this.#listed.delete(socket) || this.isAlive) return;
            const error = fail('ACP_KOK_SETUP','disconnected');
            if (this.#turn) this.#turn.invalid ??= error;
            this.#onFatal?.(error);
        };
        socket.once('end', disconnected);
        socket.once('close', () => {
            this.#sockets.delete(socket);
            disconnected();
        });
        let authorized = false, buf = '';
        socket.on('data', chunk => {
            try {
                buf += chunk;
                if (buf.length > (authorized ? 4_194_304 : 131072)) return socket.destroy();
                let pos;
                while ((pos = buf.indexOf('\n')) !== -1) {
                    const line = buf.slice(0,pos);
                    buf = buf.slice(pos+1);
                    if (!authorized) {
                        if (line !== this.#nonce) return socket.destroy();
                        authorized = true;
                        socket.setTimeout(0);
                        continue;
                    }
                    const {jsonrpc, method, params, id} = JSON.parse(line);
                    if (jsonrpc !== '2.0' || id == null) continue;
                    const reply = this.#rpc(socket, method, params);
                    socket.write(JSON.stringify({jsonrpc:'2.0', id, ...reply}) + '\n');
                }
            } catch { socket.destroy(); }
        });
    }
    #rpc(socket, method, params) {
        switch (method) {
            case 'initialize': return {result:{
                protocolVersion:['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(params?.protocolVersion)
                    ? params.protocolVersion : '2025-11-25',
                capabilities:{tools:{}}, serverInfo:{name:SERVER, version:'1.4.3'},
            }};
            case 'ping': return {result:{}};
            case 'tools/list':
                this.#listed.add(socket);
                this.#wake();
                return {result:{tools:this.#tools}};
            case 'tools/call': return {result:this.#call(params?.name, params?.arguments)};
            default: return {error:{code:-32601, message:'Unsupported'}};
        }
    }
    #invalid(turn, reason) {
        turn.invalid = fail('ACP_KOK_INVALID',reason);
        // Queue the MCP error response first. Abort the ACP request without
        // waiting for the model to acknowledge a turn that cannot succeed.
        queueMicrotask(() => {
            if (this.#turn === turn) this.#onFatal?.(turn.invalid);
        });
        return result('Invalid or out-of-order KOK request. Stop.', true);
    }
    #call(name, args) {
        const turn = this.#turn;
        if (!turn || turn.signal?.aborted || turn.invalid) return result('Turn unavailable. Stop.', true);
        if (turn.receipt) return this.#invalid(turn,'duplicate');
        if (!this.#tools.some(t => t.name === name)) return this.#invalid(turn,'tool');
        if (name === READ) {
            if (turn.read) return this.#invalid(turn,'duplicate');
            if (!turn.material || !args || Object.keys(args).length !== 1 || !Object.hasOwn(args,'request_id'))
                return this.#invalid(turn,'schema');
            if (args.request_id !== turn.material.request_id) return this.#invalid(turn,'wrong_id');
            turn.read = true;
            return result(JSON.stringify(turn.material));
        }
        if (name !== EMIT) return this.#invalid(turn,'tool');
        if (turn.material && !turn.read) return this.#invalid(turn,'order');
        try {
            turn.receipt = validateReceipt(args, this.#immersion);
        } catch { return this.#invalid(turn,'schema'); }
        return result('Accepted. End this turn immediately. Do not repeat the answer or call more tools.');
    }
    get isAlive() {
        return this.#listed.size > 0;
    }
    async ready(signal) {
        if (signal?.aborted) throw fail('ACP_CANCELLED');
        if (!this.isAlive) {
            let timer, stop;
            try {
                await Promise.race([this.#ready, new Promise(resolve => {
                    stop = () => resolve();
                    signal?.addEventListener('abort', stop, { once:true });
                    timer = setTimeout(resolve, 5000);
                })]);
            } finally {
                clearTimeout(timer);
                signal?.removeEventListener('abort', stop);
            }
        }
        if (signal?.aborted) throw fail('ACP_CANCELLED');
        if (!this.isAlive) throw fail('ACP_KOK_SETUP');
    }
    begin(material, signal) {
        if (!this.isAlive || this.#turn || this.#tools.some(t => t.name === READ) !== Boolean(material))
            throw fail('ACP_KOK_SETUP');
        this.#turn = { material, signal, read:false };
    }
    get acceptsText() {
        const turn = this.#turn;
        return Boolean(turn && !turn.invalid && !turn.receipt && (!turn.material || turn.read));
    }
    finish() {
        const turn = this.#turn;
        this.#turn = undefined;
        if (!turn || turn.signal?.aborted) throw fail('ACP_CANCELLED');
        if (turn.invalid) throw turn.invalid;
        if (turn.material && !turn.read) throw fail('ACP_KOK_READ');
        return { read:turn.read, receipt:turn.receipt };
    }
    close() {
        this.#turn = undefined;
        this.#wake();
        this.#listed.clear();
        for (const socket of this.#sockets) socket.destroy();
        this.#server?.close();
    }
}
