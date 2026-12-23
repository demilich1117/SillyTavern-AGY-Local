import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const sessionId = randomUUID();
const scenario = process.argv[2];
const emit = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
let turn;
let count = 0;
function chunk(sessionUpdate, text, id = sessionId) {
    emit({ method: 'session/update', params: { sessionId: id, update: {
        sessionUpdate, content: { type: 'text', text },
    } } });
}

for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params, result, error } = JSON.parse(line);
    const ok = value => emit({ id, result: value });
    const fail = code => emit({ id, error: { code, message: 'SECRET FROM CLI' } });
    if (method === 'initialize') {
        if (scenario === 'auth') fail(-32000);
        else if (scenario !== 'hang') ok({ protocolVersion: 1 });
    } else if (method === 'session/new') {
        if (params.cwd !== process.cwd() || params.mcpServers.length) process.exit(5);
        ok({ sessionId, models: {
            currentModelId: 'a', availableModels: [{ modelId: 'a', name: 'First' }, { modelId: 'b' }],
        } });
    } else if (method === 'session/set_model') {
        if (params.modelId !== 'b' || params.sessionId !== sessionId) process.exit(6);
        ok({});
    } else if (method === 'session/close') {
        ok({});
    } else if (method === 'session/prompt') {
        if (params.sessionId !== sessionId || params.prompt[0].type !== 'text') process.exit(7);
        const text = params.prompt[0].text;
        count++;
        if (text === 'exit') process.exit(2);
        if (text === 'malformed') { process.stdout.write('SECRET\n'); continue; }
        if (text === 'fail') { fail(-32603); continue; }
        if (text === 'wait') { chunk('agent_message_chunk', 'start'); continue; }
        if (text === 'empty') { ok({ stopReason: 'end_turn' }); continue; }
        if (text === 'permission') {
            turn = id;
            emit({ id: 501, method: 'session/request_permission', params: {
                options: [{ kind: 'allow_always', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
            } });
            continue;
        }
        chunk('agent_thought_chunk', 'hidden');
        chunk('agent_message_chunk', 'unrelated', 'other');
        chunk('agent_message_chunk', '回复');
        chunk('agent_message_chunk', count + '-' + text);
        ok({ stopReason: text.startsWith('stop:') ? text.slice(5) : 'end_turn',
            usage: { inputTokens: 22, totalTokens: -99, extra: 'hidden' } });
    } else if (id === 501 && result?.outcome?.optionId === 'no') {
        emit({ id: 502, method: 'fs/read_text_file', params: {} });
    } else if (id === 502 && error?.code === -32601) {
        chunk('agent_message_chunk', 'denied');
        emit({ id: turn, result: { stopReason: 'end_turn' } });
    }
}
