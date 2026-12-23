import test from 'node:test';
import assert from 'node:assert/strict';
import { kokTest, wrapFetch } from './fixtures/integrations.mjs';
import { AuxiliaryQueue } from '../plugins/agy-local/auxiliary.mjs';
import { connect, endpoint } from '../public/scripts/extensions/third-party/agy-local/transport.js';
import { createTasks, taskOf, taskUrl, wrapTasks } from '../public/scripts/extensions/third-party/agy-local/tasks.js';

const origin = 'http://127.0.0.1:8000';
const generate = '/api/backends/chat-completions/generate';
const status = '/api/backends/chat-completions/status';
const kinds = ['table', 'theater', 'summary', 'other'];
const models = kinds.map(task => ({ id: 'gemini-' + task, name: task }));
const text = '用于测试的玩家原文';
const reply = '第一行 🪷\n第二行。';
const usage = { inputTokens: 12, outputTokens: 7, totalTokens: 19 };
const queued = position => ({ event: 'queued', position });
const start = { event: 'start', model: 'gemini-table' };
const done = { event: 'done', answer: { content: reply }, usage };
const body = (extra = {}) => ({
    chat_completion_source: 'custom', custom_url: taskUrl('table'), model: 'main-model',
    messages: [{ role: 'user', content: text }], ...extra,
});
const init = (extra, signal) => ({
    method: 'POST', headers: { Authorization: 'Bearer caller-key' }, body: JSON.stringify(body(extra)), signal,
});

// Split inside multibyte code points. Every fetch in this suite ends at an in-memory responder.
function ndjson(frames, tail = '') {
    const bytes = new TextEncoder().encode(frames.map(frame => JSON.stringify(frame) + '\n').join('') + tail);
    return new Response(new ReadableStream({ start(sink) {
        for (let i = 0; i < bytes.length; i += 3) sink.enqueue(bytes.subarray(i, i + 3));
        sink.close();
    } }), { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } });
}

function setup({ next, changed, kok = {}, ready = true } = {}) {
    const calls = [], history = [], main = [], kokReads = [];
    const aux = Object.fromEntries(models.map(({ id, name }) => [name, { enabled: true, model: id }]));
    const ctx = {
        mainApi: 'textgenerationwebui', chatId: 'one', characterId: 4, groupId: null,
        getCurrentChatId() { return this.chatId; },
        extensionSettings: { agy_local: { aux } },
    };
    const record = () => main.push('主聊天');
    const transport = connect({
        origin, getTasks: () => ready ? tasks : undefined, track: record, notify: record, observe: record, consume: record,
        headers: () => ({ 'X-CSRF-Token': 'csrf', Authorization: 'Bearer old-api-key', 'X-Other': 'old-api-key' }),
        async next(path, options) {
            calls.push({ path, options });
            if (next) return next(path, options);
            if (path === endpoint + 'models') return Response.json({ models });
            if (path !== endpoint + 'aux') return new Response('pass');
            const { model } = JSON.parse(options.body);
            return ndjson([queued(2), queued(1), { ...start, model }, done]);
        },
    });
    const tasks = createTasks({ context: () => ctx, execute: transport.auxiliary, changed(snapshot) {
        history.push(structuredClone(snapshot));
        changed?.(snapshot);
    } });
    const outer = wrapFetch(transport.intercept, origin, () => { kokReads.push(1); return kok; });
    const fetch = wrapTasks(outer, origin, transport.respond);
    return { tasks, ctx, aux, fetch, calls, history, main, kokReads, intercept: transport.intercept };
}

test('仅明确辅助地址选路，任务类型、模型及提示词都不改变普通请求', async () => {
    const { fetch, tasks, calls } = setup();
    for (const task of kinds) {
        const expected = 'agy-local://aux/' + task;
        assert.deepEqual(tasks.route(task), { chat_completion_source: 'custom', custom_url: expected, model: 'gemini-' + task });
        assert.equal(taskOf(body({ custom_url: ' ' + expected + '/// ', reverse_proxy: 'https://previous.invalid' })), task);
        assert.equal(taskOf({ chat_completion_source: 'openai', reverse_proxy: expected }), task);
    }
    const unrelated = init({ custom_url: 'https://elsewhere.invalid/v1', type: 'quiet', model: 'gemini-table',
        task: 'table', messages: [{ role: 'user', content: taskUrl('table') }] });
    for (const [path, options] of [
        [generate, unrelated], ['https://other.invalid' + generate, init()], [generate + '/other', init()],
        [generate, { ...init(), method: 'PUT' }], [generate, { method: 'POST', body: '{"agy-local:"' }],
    ]) {
        assert.equal(await (await fetch(path, options)).text(), 'pass');
        assert.equal(calls.at(-1).path, path);
        assert.equal(calls.at(-1).options, options);
    }
    assert.equal(calls.length, 5);
    assert.deepEqual(tasks.snapshot(), { jobs: [], recent: [] });
});

test('错源、地址冲突、主聊天标记、关闭的任务与缺失配置就地报错，不回退其他服务', async () => {
    const { fetch, calls, tasks, aux } = setup();
    for (const extra of [
        { chat_completion_source: 'openai' }, { chat_completion_source: 'claude' },
        { custom_url: taskUrl('unknown') }, { custom_url: taskUrl('table') + '/v1' },
        { custom_url: taskUrl('table') + '?model=other' }, { reverse_proxy: taskUrl('theater') },
        { __agyLocal: 'main-ticket' }, { __agyLocalCancelled: true },
    ]) {
        assert.equal(taskOf(body(extra)), 'invalid');
        assert.equal((await fetch(generate, init(extra))).status, 422);
    }
    const cold = setup({ ready: false });
    assert.equal((await cold.fetch(generate, init())).status, 422);
    assert.equal(cold.calls.length, 0);
    for (const task of ['constructor', '__proto__', ['table']]) assert.throws(() => tasks.route(task));
    for (const model of ['', 'agy-default', ' agy-default ', 'x\ny', 'x'.repeat(201)]) {
        aux.table.model = model;
        await assert.rejects(tasks.run('table', text));
    }
    aux.table = { enabled: false, model: 'gemini-table' };
    for (const path of [status, generate]) assert.equal((await fetch(path, init())).status, 422);
    assert.equal(calls.length, 0);
});

test('状态只列所选模型，辅助请求覆盖主模型并剥离调用方密钥、代理和无关字段', async () => {
    const { fetch, intercept, aux, calls, main, tasks } = setup();
    const req = new Request(origin + status, init({ custom_url: taskUrl('summary') }));
    assert.deepEqual(await (await fetch(req)).json(), { data: [models[2]] });
    assert.equal(req.bodyUsed, false);
    assert.equal(calls[0].path, endpoint + 'models');
    assert.equal(calls[0].options.body, '{}');
    aux.summary.model = 'missing';
    assert.equal((await fetch(status, init({ custom_url: taskUrl('summary') }))).status, 422);
    assert.deepEqual(tasks.snapshot(), { jobs: [], recent: [] });
    const request = new Request(origin + generate + '?trace=1', init({
        secret_id: 'secret-id', reverse_proxy: 'https://proxy.invalid', proxy_password: 'password',
        custom_include_headers: 'x-private: caller-key', settings: { maxRounds: 200 }, turn: 'forged-turn',
        messages: [{ role: 'system', name: '甲', content: '说明', extras: 'private' },
            { role: 'user', content: [{ type: 'text', text: 'A' }, { type: 'text', text: text }] }],
    }));
    const response = await intercept(request);
    assert.equal(response.status, 200);
    assert.equal(request.bodyUsed, false);
    const { path, options } = calls.at(-1);
    assert.equal(path, endpoint + 'aux');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.deepEqual(Object.fromEntries(new Headers(options.headers)), {
        'content-type': 'application/json', 'x-agy-local': '1', 'x-csrf-token': 'csrf',
    });
    const sent = JSON.parse(options.body);
    assert.match(sent.turn, /^[a-f\d-]{36}$/i);
    assert.deepEqual(sent, { task: 'table', turn: sent.turn, model: 'gemini-table',
        messages: [{ role: 'system', name: '甲', content: '说明' }, { role: 'user', content: 'A\n' + text }] });
    assert.deepEqual(main, []);
});

kokTest('原生 JSON 和 SSE 走独立辅助通道，外层跳过严格 KOK，普通请求仍交给 KOK', async () => {
    const { fetch, calls, kokReads, tasks, main } = setup({ kok: { input: true, output: true, strictOutput: true, immersion: true } });
    for (const stream of [false, true]) {
        const args = init({ stream, type: 'normal', chat_completion_source: 'openai', custom_url: undefined,
            reverse_proxy: taskUrl('theater'), model: 'other-model' });
        const response = await fetch(new Request(origin + generate, args));
        assert.equal(response.status, 200);
        let data;
        if (stream) {
            assert.match(response.headers.get('content-type'), /^text\/event-stream/);
            const chunks = (await response.text()).split('\n\n');
            assert.deepEqual(chunks.slice(1), ['data: [DONE]', '']);
            assert.ok(chunks[0].startsWith('data: '));
            data = JSON.parse(chunks[0].slice(6));
        } else data = await response.json();
        assert.equal(data.id, 'agy-' + tasks.snapshot().recent[0].turn);
        assert.equal(data.model, 'gemini-theater');
        assert.deepEqual(data.usage, { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 });
        assert.deepEqual(data.choices, [{ index: 0, [stream ? 'delta' : 'message']: { role: 'assistant', content: reply }, finish_reason: 'stop' }]);
        assert.deepEqual(JSON.parse(calls.at(-1).options.body).messages, body().messages);
    }
    assert.equal(kokReads.length, 0);
    assert.deepEqual(main, []);
    await fetch(generate, init({ custom_url: 'https://elsewhere.invalid/v1', type: 'quiet', messages: [] }));
    assert.equal(kokReads.length, 1);
});

test('只接收纯文字，不静默删除工具、图片、结构化与多候选要求', async () => {
    const { fetch, calls, tasks } = setup();
    for (const extra of [
        { tools: [{ type: 'function' }] }, { functions: [{}] }, { function_call: {} }, { tool_choice: 'auto' },
        { __blueprint_tool_input: true }, { enable_web_search: true }, { request_images: true }, { n: 2 },
        { json_schema: {} }, { response_format: {} }, { responseSchema: {} }, { responseMimeType: 'application/json' },
        { messages: [] }, { messages: [{ role: 'tool', content: text }] },
        { messages: [{ role: 'assistant', content: text, tool_calls: [{}] }] },
        { messages: [{ role: 'user', content: [{ type: 'image_url' }] }] },
    ]) assert.equal((await fetch(generate, init(extra))).status, 422);
    await assert.rejects(tasks.run('summary', Array(8193).fill(body().messages[0])));
    assert.equal(calls.length, 0);
    assert.deepEqual(tasks.snapshot(), { jobs: [], recent: [] });
});

test('直接任务通过真实辅助队列与模拟驱动交付，排位、用量与统计不含原文', async t => {
    const sent = [], closed = [];
    const queue = new AuxiliaryQueue({
        async open({ model }) { return { id: 'offline', currentModel: model }; },
        async send(id, prompt) { sent.push(prompt); return { text: reply, usage, stopReason: 'end_turn' }; },
        async close(id) { closed.push(id); },
    });
    t.after(() => queue.dispose());
    const { tasks, history, calls } = setup({
        async next(path, options) {
            const frames = [];
            await queue.run(JSON.parse(options.body), options.signal, frame => frames.push(frame));
            return ndjson(frames);
        },
        changed(snapshot) {
            if (snapshot.jobs.length) snapshot.jobs[0].model = 'tampered';
            throw new Error('计数器异常');
        },
    });
    const result = await tasks.run('summary', text);
    assert.deepEqual(result, { turn: JSON.parse(calls[0].options.body).turn, content: reply, model: 'gemini-summary', usage });
    assert.equal(sent.length, 1);
    assert.ok(sent[0].includes(text));
    assert.deepEqual(closed, ['offline']);
    assert.deepEqual(history.map(r => r.jobs[0]?.state ?? r.recent[0].state), ['等待中', '排队第 1 位', '生成中', '完成']);
    assert.doesNotMatch(JSON.stringify(history), /玩家原文|第一行|tampered/);
    const row = tasks.snapshot().recent[0];
    assert.equal(row.tokens, 19);
    row.tokens = 0;
    assert.equal(tasks.snapshot().recent[0].tokens, 19);
    tasks.clear();
    assert.deepEqual(tasks.snapshot(), { jobs: [], recent: [] });
});

test('界面队列有上限，可按轮次、任务和调用方信号取消，不重发也不影响其他任务', async () => {
    const { calls, tasks, fetch } = setup({ next: (_, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }) });
    await assert.rejects(tasks.run('table', text, { signal: AbortSignal.abort() }), { name: 'AbortError' });
    const ctrl = new AbortController();
    const pending = [fetch(generate, init({}, ctrl.signal)), ...['summary', 'theater', 'summary', 'other', 'table'].map(k => tasks.run(k, text))];
    const results = Promise.allSettled(pending);
    const { jobs } = tasks.snapshot();
    assert.equal(jobs.length, 6);
    await assert.rejects(tasks.run('table', text), /队列/);
    assert.equal(calls.length, 6);
    ctrl.abort();
    tasks.cancel(jobs[2].turn);
    tasks.cancelAll('summary');
    assert.deepEqual(calls.map(call => call.options.signal.aborted), [true, true, true, true, false, false]);
    tasks.cancelAll();
    for (const item of await results) {
        assert.equal(item.status, 'rejected');
        assert.equal(item.reason.name, 'AbortError');
    }
    assert.deepEqual(tasks.snapshot().jobs, []);
    assert.deepEqual(tasks.snapshot().recent.map(job => job.state), Array(6).fill('取消'));
    assert.equal(calls.length, 6);
});

test('开始接收后取消即使已缓冲尾帧也不交付，取消后新任务独立执行', async () => {
    const ctrl = new AbortController();
    const { tasks, calls, fetch } = setup({ changed: ({ jobs }) => {
        if (jobs.some(job => job.state === '生成中')) ctrl.abort();
    } });
    await assert.rejects(fetch(generate, init({ stream: true }, ctrl.signal)), { name: 'AbortError' });
    assert.equal(tasks.snapshot().recent[0].state, '取消');
    assert.equal(calls[0].options.signal.aborted, true);
    assert.equal((await tasks.run('summary', text)).content, reply);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].options.signal.aborted, false);
    assert.deepEqual(tasks.snapshot().recent.map(job => job.state), ['完成', '取消']);
});

test('完成前切换聊天或角色不交旧回复，群聊换发言者不误判，最近记录只留 20 条', async () => {
    const { tasks, ctx, history } = setup();
    for (const update of [{ chatId: 'two' }, { characterId: 5 }, { groupId: 1 }, { groupId: 2 }]) {
        const pending = tasks.run('table', text);
        Object.assign(ctx, update);
        await assert.rejects(pending, /聊天已切换/);
        assert.equal(tasks.snapshot().recent[0].state, '失败');
    }
    const pending = tasks.run('table', text);
    ctx.characterId = 6;
    assert.equal((await pending).content, reply);
    for (let i = 0; i < 19; i++) await tasks.run('other', text);
    const recent = tasks.snapshot().recent;
    assert.equal(recent.length, 20);
    assert.ok(recent.every(job => job.state === '完成'));
    assert.equal(recent.at(-1).task, 'table');
    assert.deepEqual(history.slice(0, 4).map(row => row.jobs[0].state), ['等待中', '排队第 2 位', '排队第 1 位', '生成中']);
});

test('伪造模型、夹带工具、错序或截断的辅助回复一律不生成正常 SSE', async () => {
    const invalid = [
        () => Response.json(done), () => ndjson([]), () => ndjson([start]), () => ndjson([done]),
        () => ndjson([start], JSON.stringify(done)), () => ndjson([start], 'not-json\n'),
        ...[
            [queued(0), start, done], [queued('private'), start, done], [queued(1.5), start, done],
            [start, queued(1), done], [start, start, done], [start, { event: 'text', delta: 'partial' }, done],
            [{ ...start, model: 'wrong' }, done], [start, { ...done, model: 'wrong' }],
            [start, { ...done, answer: { content: ' ' } }],
            [start, { ...done, answer: { content: reply, tool_calls: [{}] } }],
            [start, { ...done, answer: { content: reply, function_call: {} } }],
            [start, { event: 'error', error: '中断', usage }, done],
        ].map(frames => () => ndjson(frames)),
    ];
    for (const [index, next] of invalid.entries()) {
        const { fetch, tasks, calls, history } = setup({ next });
        const response = await fetch(generate, init({ stream: true }));
        assert.ok(!response.ok, '异常组合 #' + index);
        assert.ok((await response.json()).error.message);
        assert.equal(calls.length, 1);
        assert.equal(tasks.snapshot().recent[0].state, '失败');
        assert.doesNotMatch(JSON.stringify(history), /private|partial|第一行/);
    }
});

test('失败保留已发生用量，非法 token 数和连接异常详情不外泄', async () => {
    const badUsage = { totalTokens: 'private', inputTokens: -2, outputTokens: 1.5 };
    for (const [next, expected, tokens] of [
        [() => Response.json({ error: '满', usage }, { status: 429 }), 429, 19],
        [() => ndjson([start, { event: 'error', error: '失败', usage }]), 422, 19],
        [() => Response.json({ error: '失败', usage: badUsage }, { status: 502 }), 502, undefined],
        [() => ndjson([start, { ...done, usage: badUsage }]), 200, undefined],
        [() => { throw new TypeError('private'); }, 422, undefined],
    ]) {
        const { fetch, tasks, calls } = setup({ next });
        const response = await fetch(generate, init());
        assert.equal(response.status, expected);
        assert.equal(tasks.snapshot().recent[0].tokens, tokens);
        assert.doesNotMatch(await response.text(), /private/);
        assert.equal(calls.length, 1);
    }
});
