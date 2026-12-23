// Offline ACP peer. Only the agent is simulated. Launch the actual MCP relay
// supplied by session/new, then use JSON-RPC over its stdio like an MCP client.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const sessionId = 'offline-kok';
const scenario = process.argv[2];
const send = (stream, frame) => stream.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
let relay, replies, previous;
let seq = 0, turn = 0;

async function rpc(method, params = {}) {
    const id = ++seq;
    send(relay.stdin, { id, method, params });
    const reply = JSON.parse((await replies.next()).value);
    assert.equal(reply.id, id);
    assert.ok(reply.result && !reply.result.isError);
    return reply.result;
}

async function connect(servers) {
    assert.equal(servers.length, 1);
    const { command, args, name, env } = servers[0];
    assert.equal(name, 'koklocal');
    assert.equal(command, process.execPath);
    assert.deepEqual(args, [fileURLToPath(new URL('../../plugins/agy-local/relay.mjs', import.meta.url))]);
    relay = spawn(command, args, {
        env: { ...process.env, ...Object.fromEntries(env.map(e => [e.name, e.value])) },
        windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'inherit'],
    });
    replies = createInterface({ input: relay.stdout })[Symbol.asyncIterator]();
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    send(relay.stdin, { method: 'notifications/initialized' });
    const { tools } = await rpc('tools/list');
    assert.deepEqual(tools.map(t => t.name).sort(), ['kok_emit_answer', 'kok_read_input']);
}

async function respond(params) {
    assert.equal(params.sessionId, sessionId);
    const prompt = params.prompt.map(p => p.text).join('\n');
    const request_id = /"request_id"\s*:\s*"([a-f0-9]{32})"/.exec(prompt)?.[1];
    assert.ok(request_id && request_id !== previous);
    previous = request_id;
    const read = await rpc('tools/call', { name: 'kok_read_input', arguments: { request_id } });
    const material = JSON.parse(read.content[0].text);
    assert.equal(material.request_id, request_id);
    // Each input contains a fresh UUID that must never appear in the ACP prompt.
    const ticket = /[0-9a-f-]{36}/.exec(material.input)?.[0];
    assert.ok(ticket && !JSON.stringify(params).includes(ticket));
    const content = '第' + (++turn) + '封回信。\n' + material.input;
    await rpc('tools/call', { name: 'kok_emit_answer', arguments: { status: 'completed', content } });
    // First turn has no text at all. The second ends with an unrelated closing remark.
    if (turn > 1) send(process.stdout, { method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '模拟 CLI 收尾语' },
    } } });
}

try {
    for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        const ok = result => send(process.stdout, { id, result });
        if (method === 'initialize') {
            assert.equal(params.clientInfo.version, '1.4.3');
            ok({ protocolVersion: 1 });
        }
        else if (method === 'session/new') {
            await connect(params.mcpServers);
            ok({ sessionId });
        } else if (method === 'session/prompt') {
            // Leave the prompt pending until our parent explicitly cancels it.
            if (scenario === 'bad-read' || scenario === 'disconnect') {
                process.exitCode = 81;
                if (scenario === 'disconnect') relay.stdin.end();
                else send(relay.stdin, { id: ++seq, method: 'tools/call',
                    params: { name: 'kok_read_input', arguments: {request_id:'a'.repeat(32)} } });
                continue;
            }
            await respond(params);
            ok({ stopReason: 'end_turn' });
        } else if (method === 'session/cancel') {
            assert.equal(params.sessionId, sessionId);
            process.exitCode = 0;
            break;
        } else if (method === 'session/close') {
            ok({});
            break;
        } else break;
    }
} finally {
    relay?.stdin.end();
}
