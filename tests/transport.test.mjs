import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { kokTest, wrapFetch } from './fixtures/integrations.mjs';
import { Conversation, UserError } from '../plugins/agy-local/conversation.mjs';
import { address, connect, endpoint } from '../public/scripts/extensions/third-party/agy-local/transport.js';

const origin = 'http://127.0.0.1:8000';
const generate = '/api/backends/chat-completions/generate';
const status = '/api/backends/chat-completions/status';
const models = [{ id: 'gemini-local', name: 'Local' }];
const scope = randomUUID();
const prompt = '第二次钟响后又发生了什么？';
const answer = '雨停了。\n\n“走吧。” 🌂';
const marker = payload => '[[KOK_EMIT_1]]\n' + JSON.stringify(payload);
const body = (extra = {}) => ({
    chat_completion_source: 'custom', custom_url: address, model: 'gemini-local',
    type: 'normal', char_name: '林', user_name: '雨', __agyLocal: 'local-ticket',
    messages: [{ role: 'system', content: '钟楼' }, { role: 'user', content: prompt }],
    ...extra,
});
const init = (extra, signal) => ({
    method: 'POST', headers: { Authorization: 'Bearer caller-secret' },
    body: JSON.stringify(body(extra)), signal,
});

// Split even the UTF-8 bytes inside an emoji. No actual fetch, CLI or ST process.
function ndjson(frames, trailing = '') {
    const bytes = new TextEncoder().encode(frames.map(frame => JSON.stringify(frame) + '\n').join('') + trailing);
    return new Response(new ReadableStream({
        start(controller) {
            for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.subarray(i, i + 3));
            controller.close();
        },
    }), { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } });
}

function setup(t, { mode = {}, reply = answer, next, kokMode = 'text', observe, permit = {} } = {}) {
    const calls = [], notifications = [], reports = [], drafts = [], controls = [], prompts = [];
    const conversation = new Conversation({
        open: async () => ({ id: randomUUID(), currentModel: models[0].id, models }),
        close: async () => {},
        async send(id, text, { onText, material }) {
            prompts.push(text);
            onText(reply.slice(0, 3));
            onText(reply.slice(3));
            return { text: reply, stopReason: 'end_turn', read: Boolean(material), usage: { inputTokens: 4, outputTokens: 5, totalTokens: 9 } };
        },
    });
    t.after(() => conversation.reset());
    const transport = connect({
        origin, observe,
        headers: () => ({ Authorization: 'Bearer host-secret', 'x-csrf-token': 'csrf', 'x-other': 'host-secret' }),
        notify: message => notifications.push(message),
        track: ctrl => controls.push(ctrl),
        consume: data => data.__agyLocal === 'local-ticket' ? { scope, turn: randomUUID(), kokMode, ...permit } : null,
        async next(path, options) {
            calls.push({ path, options });
            if (next) return next(path, options);
            if (path === endpoint + 'models') return Response.json({ models });
            if (path !== endpoint + 'turn') throw new Error('Unexpected URL');
            const frames = [];
            try {
                await conversation.run(JSON.parse(options.body), options.signal, event => frames.push(event));
            } catch (error) {
                if (!(error instanceof UserError)) throw error;
                if (!frames.length) return Response.json({ error: error.message }, { status: error.status });
                frames.push({ event: 'error', error: error.message });
            }
            return ndjson(frames);
        },
    });
    const fetch = wrapFetch(transport.intercept, origin, () => mode, line => reports.push(line),
        () => [{ is_user: true, name: '雨', mes: prompt }], () => (_id, draft) => drafts.push(draft));
    return { ...transport, fetch, calls, notifications, reports, drafts, controls, prompts };
}

async function readReply(response, stream) {
    assert.equal(response.status, 200);
    let result;
    if (stream) {
        assert.match(response.headers.get('Content-Type'), /^text\/event-stream/);
        const data = (await response.text()).trimEnd().split('\n\n');
        assert.equal(data.pop(), 'data: [DONE]');
        const events = data.map(event => JSON.parse(event.slice(6)));
        assert.equal(events.at(-1).choices[0].finish_reason, 'stop');
        result = events.map(event => event.choices[0].delta.content ?? '').join('');
        assert.equal(events.at(-1).usage.total_tokens, 9);
        assert.doesNotMatch(JSON.stringify(events), /tool_calls|kok_emit_answer|KOK_EMIT_1/);
    } else {
        const data = await response.json();
        assert.equal(data.choices[0].finish_reason, 'stop');
        assert.deepEqual(data.usage, { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 });
        assert.doesNotMatch(JSON.stringify(data), /tool_calls|kok_emit_answer|KOK_EMIT_1/);
        result = data.choices[0].message.content;
    }
    assert.equal(result, answer);
}

test('其他来源、路由、连接与方法原样透传，改了连接的本机轮次不得误发', async t => {
    const { intercept, calls, controls } = setup(t, { next: () => new Response('bypass') });
    for (const [path, options] of [
        ['https://elsewhere.invalid' + generate, init()],
        [generate + '/other', init()],
        [generate, { method: 'GET' }],
        [generate, init({ custom_url: 'https://example.invalid/v1', __agyLocal: undefined })],
        [generate, { method: 'POST', body: '{' }],
    ]) {
        assert.equal(await (await intercept(path, options)).text(), 'bypass');
        assert.equal(calls.at(-1).path, path);
        assert.equal(calls.at(-1).options, options);
    }
    assert.equal((await intercept(generate, init({ custom_url: 'https://example.invalid/v1' }))).status, 422);
    for (const custom_url of [address, 'https://example.invalid/v1']) {
        const response = await intercept(generate, init({ custom_url, __agyLocal: undefined, __agyLocalCancelled: true }));
        assert.equal(response.status, 422);
        assert.match(await response.text(), /取消/);
    }
    assert.equal(calls.length, 5);
    assert.equal(controls.length, 0);
});

test('面板只观察本地手动轮次的元数据和首次可见文本事件，回调异常不干扰交付', async t => {
    const permit = { settings: { idleMinutes: 30 }, historyHint: { start: 1, end: 2, count: 2 } };
    const usage = { inputTokens: 4, outputTokens: 5, totalTokens: 9, cachedReadTokens: 2 };
    for (const stream of [false, true]) {
        const seen = [];
        const { intercept, manage, calls } = setup(t, {
            permit,
            observe(part, request) {
                seen.push(structuredClone({ part, request }));
                if (part.usage) part.usage.totalTokens = 999;
                throw new Error('坏掉的计数器');
            },
            next: path => path === endpoint + 'models' ? Response.json({ models }) : ndjson([
                { event: 'start', v: '1.6.2', buffered: !stream, model: 'real-model', metrics: { sentBytes: 500 },
                    messages: body().messages },
                ...(stream ? ['', answer.slice(0, 3), answer.slice(3)].map(delta => ({ event: 'text', delta })) : []),
                { event: 'done', usage, metrics: { totalMs: 200 }, ...(!stream ? { answer: { content: answer } } : {}) },
            ]),
        });
        await manage('models');
        await intercept(status, init());
        await intercept(generate, init({ __agyLocal: undefined }));
        assert.deepEqual(seen, []);
        const options = init({ stream, historyHint: { start: -1 }, settings: { idleMinutes: 1 } });
        await readReply(await intercept(generate, options), stream);
        const sent = JSON.parse(calls.at(-1).options.body);
        assert.deepEqual(sent.settings, permit.settings);
        assert.deepEqual(sent.historyHint, permit.historyHint);
        assert.deepEqual(seen.map(item => item.part.event), stream ? ['start', 'text', 'done'] : ['start', 'done']);
        assert.equal(seen[0].part.model, 'real-model');
        assert.equal(seen[0].part.v, '1.6.2');
        assert.deepEqual(seen[0].part.metrics, { sentBytes: 500 });
        assert.deepEqual(seen.at(-1).part.metrics, { totalMs: 200 });
        assert.deepEqual(seen.at(-1).part.usage, usage);
        assert.ok(seen.every(item => item.request.turn === sent.turn && item.request.model === sent.model));
        assert.doesNotMatch(JSON.stringify(seen), /雨停了|走吧|钟楼|第二次钟响|historyHint|messages|answer|delta/);
    }
});

test('预检和 HTTP 失败也保留用量与容量元数据，管理路由不计入轮次', async t => {
    const metrics = { fullBytes: 190000 }, usage = { inputTokens: 10 };
    const seen = [];
    const { intercept, manage } = setup(t, {
        observe: part => seen.push(part),
        next: () => Response.json({ error: '预检未通过', metrics, usage }, { status: 422 }),
    });
    await assert.rejects(manage('quota'), /预检未通过/);
    assert.equal((await intercept(status, init())).status, 422);
    assert.equal((await intercept(generate, init())).status, 422);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].event, 'error');
    assert.equal(seen[0].error, '预检未通过');
    assert.deepEqual(seen[0].metrics, metrics);
    assert.deepEqual(seen[0].usage, usage);
});

test('连接检测、手动请求只携带必要头和字段，剥离旧密钥、代理和自定义参数', async t => {
    const { fetch, calls, prompts } = setup(t);
    const list = await (await fetch(status, init())).json();
    assert.deepEqual(list.data.map(m => m.id), ['agy-default', 'gemini-local']);
    assert.equal(calls[0].path, endpoint + 'models');
    assert.equal(calls[0].options.body, '{}');
    const request = new Request(origin + generate + '?ui=1', init({
        custom_url: address + '/', reverse_proxy: 'proxy-secret', proxy_password: 'proxy-secret',
        api_key: 'api-secret', custom_include_headers: 'secret', custom_include_body: 'secret',
        executable: 'secret', args: ['secret'], env: { test: 'secret' }, logit_bias: 'secret', kokMode: 'native',
    }));
    await readReply(await fetch(request), false);
    assert.equal(request.bodyUsed, false);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].path, endpoint + 'turn');
    assert.equal(JSON.parse(calls[1].options.body).kokMode, 'text');
    for (const { options } of calls) {
        assert.equal(options.method, 'POST');
        assert.equal(options.redirect, 'error');
        assert.equal(options.cache, 'no-store');
        assert.deepEqual(Object.fromEntries(new Headers(options.headers)), {
            'content-type': 'application/json', 'x-agy-local': '1', 'x-csrf-token': 'csrf',
        });
        assert.doesNotMatch(options.body, /secret|local-ticket|custom_url|executable|reverse_proxy/);
    }
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /角色 林.*用户 雨/);
    assert.doesNotMatch(prompts[0], /secret/);
});

kokTest('原生白名单状态只报告实际读取和提交，兼容模式不显示原生调用', async t => {
    for (const input of [false, true]) for (const submitted of [false, true]) for (const stream of [false, true]) {
        const mode = { input, output: true, strictOutput: submitted };
        const message = submitted ? { content: null, tool_calls: [{
            id: 'call_ok', type: 'function', function: { name: 'kok_emit_answer', arguments: JSON.stringify({ content: answer }) },
        }] } : { content: answer };
        const native = setup(t, { mode, kokMode: 'native', next: () => ndjson([
            { event: 'start', native: true, buffered: true, input, output: true },
            { event: 'done', read: input, submitted, answer: message, usage: { inputTokens: 4, outputTokens: 5, totalTokens: 9 } },
        ]) });
        await readReply(await native.fetch(generate, init({ stream, kokMode: 'text' })), stream);
        assert.equal(native.calls.length, 1);
        assert.equal(JSON.parse(native.calls[0].options.body).kokMode, 'native');
        const status = native.notifications.at(-1);
        assert.match(status, /原生白名单/);
        assert.equal(status.includes('已读取本轮输入'), input);
        assert.equal(status.includes('已提交回复'), submitted);
        assert.equal(status.includes('直接返回正文'), !submitted);
    }
    const text = setup(t, { mode: { input: true, output: true }, reply: marker({ content: answer }) });
    await readReply(await text.fetch(generate, init()), false);
    assert.doesNotMatch(text.notifications.join(' '), /原生白名单|已读取本轮输入|已提交回复/);
});

test('原生回执与工具状态冲突时拒绝交付且不自动重试', async t => {
    for (const flags of [{ read: false }, { read: true, submitted: true }, { read: 'yes' }]) {
        const { intercept, calls, notifications } = setup(t, { kokMode: 'native', next: () => ndjson([
            { event: 'start', native: true, buffered: true, input: true, output: true },
            { event: 'done', ...flags, answer: { content: answer } },
        ]) });
        const response = await intercept(generate, init());
        assert.equal(response.status, 502);
        assert.doesNotMatch(await response.text(), /雨停了|走吧/);
        assert.doesNotMatch(notifications.join(' '), /已读取本轮输入|已提交回复/);
        assert.equal(calls.length, 1);
    }
});

test('原生请求不接受旧服务端的文本转换，显式选文字兼容也不能被切换为原生', async t => {
    for (const kokMode of ['native', 'text']) for (const stream of [false, true]) {
        const { intercept, calls, notifications } = setup(t, { kokMode, next: () => ndjson([
            { event: 'start', native: kokMode === 'text' ? true : undefined, buffered: true, output: true },
            { event: 'done', answer: { content: answer } },
        ]) });
        const response = await intercept(generate, init({ stream }));
        const raw = await response.text();
        assert.match(raw, /调用方式不一致/);
        assert.doesNotMatch(raw, /雨停了|走吧|\[DONE\]/);
        assert.match(notifications.at(-1), /重启酒馆/);
        assert.equal(calls.length, 1);
    }
});

async function panelFixture(t) {
    const ui = {}, listeners = {}, events = {}, sent = [];
    const textarea = { id: 'send_textarea', value: '' };
    let saved = 0;
    const ctx = {
        mainApi: 'openai', characterId: 1, chatCompletionSettings: body({ custom_model: 'gemini-local' }), extensionSettings: {},
        chat: [{ is_user: true, name: '雨', mes: prompt }],
        eventTypes: new Proxy({}, { get: (_, key) => key }),
        eventSource: { on(key, fn) { events[key] = fn; } },
        saveSettingsDebounced() { saved++; }, getRequestHeaders: () => ({}),
    };
    const element = () => ({
        children: [],
        options: [],
        add(option) { this.options.push(option); },
        querySelector(selector) { return ui[selector] ??= element(); },
        addEventListener(key, fn) { this[key] = fn; },
        setAttribute(key, value) { this[key] = value; },
        append(...nodes) { this.children.push(...nodes); },
        replaceChildren(...nodes) { this.children = nodes; },
    });
    const page = {
        getElementById: id => id === 'send_textarea' ? textarea :
            id === 'kok-envelope-settings' && ctx.extensionSettings.keep_on_keeping_on ? {} : null,
        querySelector: () => ({ append() {} }),
        addEventListener(key, fn) { listeners[key] = fn; },
        createElement: element,
    };
    const client = {
        addEventListener() {},
        async fetch(path, options) {
            assert.equal(path, endpoint + 'turn');
            sent.push(JSON.parse(options.body));
            return ndjson([
                { event: 'start', buffered: true, v: '1.6.2', model: 'active-model', metrics: {
                    limit: 188000, fullBytes: 170000, sentBytes: 170000, round: 1, maxRounds: 48, reason: '首次发送',
                } },
                { event: 'done', answer: { content: '隐藏的正文' }, metrics: { firstMs: 100, totalMs: 1200 },
                    usage: { totalTokens: 25, cachedReadTokens: 12 } },
            ]);
        },
    };
    for (const [key, value] of Object.entries({
        document: page, window: client, location: { origin }, SillyTavern: { getContext: () => ctx },
        Option: class { constructor(text, value) { Object.assign(this, {text, value}); } },
    })) {
        const old = Object.getOwnPropertyDescriptor(globalThis, key);
        t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
        Object.defineProperty(globalThis, key, { value, configurable: true });
    }
    await import('../public/scripts/extensions/third-party/agy-local/index.js?test=' + randomUUID());
    await events.APP_READY();
    function click(selector, isTrusted = true) {
        listeners.click({ type: 'click', isTrusted, target: { closest: query => query.split(',').includes(selector) } });
    }
    async function begin(type = 'normal', options = {}, dry = false) {
        await events.GENERATION_STARTED?.(type, options, dry);
        await events.GENERATION_AFTER_COMMANDS(type, options, dry);
    }
    function append(message = { is_user: true, name: '雨', mes: prompt }) {
        ctx.chat.push(message);
        events.MESSAGE_SENT?.(ctx.chat.length - 1, 'extension');
    }
    async function ready(type = 'normal', change = {}, stream = false) {
        const settings = ctx.chatCompletionSettings;
        Object.assign(settings, change);
        const data = body({ type, __agyLocal: undefined, stream, custom_url: settings.custom_url, model: settings.custom_model,
            custom_prompt_post_processing: settings.custom_prompt_post_processing });
        await events.CHAT_COMPLETION_SETTINGS_READY(data);
        return init(data);
    }
    async function arm(change = {}, stream=false) {
        click('#send_but');
        await begin();
        return ready('normal', change, stream);
    }
    return { client, ui, ctx, sent, events, arm, textarea, click, begin, append, ready, saves: () => saved };
}

test('角色卡先写玩家楼再 /trigger，或先填框触发发送再写楼，每条只提交一次', async t => {
    const { client, ctx, sent, events, textarea, click, begin, append, ready } = await panelFixture(t);
    for (const fill of [false, true]) {
        if (fill) {
            textarea.value = '由酒馆正则或宏替换的原文';
            click('#send_but', false);
        } else append();
        await begin();
        if (fill) {
            textarea.value = '';
            append();
        }
        const aux = body({ __agyLocal: undefined, custom_url: 'agy-local://aux/table' });
        await events.CHAT_COMPLETION_SETTINGS_READY(aux);
        assert.equal(aux.__agyLocal, undefined);
        const req = await ready('normal', {}, fill);
        assert.equal((await client.fetch(generate, req)).status, 200);
        assert.equal((await client.fetch(generate, req)).status, 403);
        events.GENERATION_ENDED();
        await begin();
        assert.equal((await client.fetch(generate, await ready())).status, 403);
        events.GENERATION_ENDED();
        ctx.chat.push({is_user:false,mes:answer});
    }
    assert.deepEqual(sent.map(s=>[s.type,s.stream]), [['normal',false],['normal',true]]);
    assert.doesNotMatch(JSON.stringify(sent), /由酒馆正则/);
});

test('只有当前聊天的真实新增玩家楼可配对普通生成，后台、过期、取消或换聊不借用', async t => {
    const { client, ctx, sent, events, textarea, click, begin, append, ready } = await panelFixture(t);
    const reject = async (type = 'normal') => {
        assert.equal((await client.fetch(generate, await ready(type))).status, 403);
        events.GENERATION_ENDED();
    };
    click('#send_but', false);
    await begin();
    await reject();
    for (const message of [{is_user:false,mes:answer},{is_user:true,is_system:true,mes:prompt},{is_user:true,mes:'  '}]) {
        append(message);
        await begin();
        await reject();
    }
    append();
    await events.GENERATION_AFTER_COMMANDS('normal', {}, false); // TavernHelper 后台 generate
    await reject();
    append();
    await begin();
    await events.GENERATION_AFTER_COMMANDS('normal', {}, false); // 主聊天准备时插入另一同类请求
    await reject();
    for (const args of [['quiet'],['normal',{},true],['normal',{quiet_prompt:'后台'}],
        ['normal',{automatic_trigger:true}],['impersonate'],['continue'],['swipe'],['regenerate']]) {
        append();
        await begin(...args);
        await reject(args[0]);
    }
    append();
    events.CHAT_CHANGED();
    await begin();
    await reject();
    append();
    await begin();
    events.GENERATION_STOPPED();
    await reject();
    append();
    await begin();
    ctx.chat.push({is_user:false,mes:answer});
    await reject();
    textarea.value = prompt;
    await begin();
    await reject(); // 没有 MESSAGE_SENT，不能只凭输入框内容
    textarea.value = '';
    t.mock.timers.enable({apis:['Date'],now:100000});
    append();
    t.mock.timers.tick(120001);
    await begin();
    await reject();
    assert.equal(sent.length,0);
});

test('角色卡写楼后切换模型、请求准备后替换末楼，都不会提交', async t => {
    const { client, ctx, sent, events, begin, append, ready } = await panelFixture(t);
    append();
    ctx.chatCompletionSettings.custom_model = 'changed';
    await begin();
    const cancelled = await ready();
    assert.equal(JSON.parse(cancelled.body).__agyLocalCancelled, true);
    assert.equal((await client.fetch(generate, cancelled)).status, 422);
    events.GENERATION_ENDED();
    append();
    await begin();
    const replaced = await ready();
    assert.ok(JSON.parse(replaced.body).__agyLocal);
    ctx.chat[ctx.chat.length-1] = {...ctx.chat.at(-1)};
    assert.equal((await client.fetch(generate, replaced)).status, 403);
    assert.equal(sent.length, 0);
});

test('主题末楼重生成转发到原生按钮，允许等待确认和删除旧回复，不留下第二次许可', async t => {
    const { client, ctx, sent, events, click, begin, ready } = await panelFixture(t);
    t.mock.timers.enable({apis:['Date','setTimeout'],now:100000});
    ctx.chat.push({is_user:false,mes:answer});
    ctx.Popup = { util: { popups: [] } };
    ctx.POPUP_TYPE = { CONFIRM: 2 };
    ctx.POPUP_RESULT = { AFFIRMATIVE: 1 };
    for (const result of [undefined, 0, 1]) {
        click('#chat .last_mes .cg-regenerate');
        const dialog = { type: 2, dlg: new EventTarget() };
        if (result !== undefined) ctx.Popup.util.popups.push(dialog);
        t.mock.timers.tick(6500);
        dialog.result = result;
        ctx.Popup.util.popups.pop();
        click('#option_regenerate', false);
        dialog.dlg.dispatchEvent(new Event('close'));
        await begin('regenerate');
        if (result === 1) ctx.chat.pop();
        assert.equal((await client.fetch(generate, await ready('regenerate'))).status, result === 1 ? 200 : 403);
        events.GENERATION_ENDED();
    }
    ctx.chat.push({is_user:false,mes:answer});
    click('#chat .last_mes .cg-regenerate');
    click('#option_regenerate', false);
    await begin('regenerate');
    ctx.chat.pop();
    assert.equal((await client.fetch(generate, await ready('regenerate'))).status,200);
    events.GENERATION_ENDED();
    click('#option_regenerate', false);
    await begin('regenerate');
    assert.equal((await client.fetch(generate, await ready('regenerate'))).status,403);
    events.GENERATION_ENDED();
    click('#option_regenerate');
    await begin('regenerate');
    assert.equal((await client.fetch(generate, await ready('regenerate'))).status,200);
    assert.deepEqual(sent.map(s=>s.type),['regenerate','regenerate','regenerate']);
});

test('已选的本机模型在面板载入后可见，重复加载档案不增加同名模型', async t => {
    const {ui, events, sent, saves} = await panelFixture(t);
    const model=ui['[data-model]'];
    assert.equal(model.value,'gemini-local');
    events.CONNECTION_PROFILE_LOADED();
    assert.deepEqual(model.options.map(o=>o.value),['gemini-local']);
    assert.equal(sent.length,0);
    assert.equal(saves(),0);
});

test('长线模式核对实际入聊的回复，在最后一次模板渲染后定位输入，停止时不提交', async t=>{
    const {client,ctx,sent,events,arm}=await panelFixture(t);
    ctx.extensionSettings.agy_local={reuseMode:'dynamic'};
    const first=await arm();
    await client.fetch(generate,first);
    assert.ok(sent[0].historyHint.long.through);
    const stored={is_user:false,name:'林',mes:'入聊后保留的正文',swipe_id:0};
    ctx.chat.push(stored);
    events.GENERATION_ENDED();
    ctx.chat.push({is_user:true,name:'雨',mes:prompt});
    const next=await arm();
    const final=JSON.parse(next.body);
    final.messages=[final.messages[0],final.messages[1],{role:'assistant',content:stored.mes},
        {role:'system',content:'输入前追加的 EJS 注入'},final.messages[1],{role:'system',content:'尾注'}];
    next.body=JSON.stringify(final);
    await client.fetch(generate,next);
    const {long,end}=sent[1].historyHint;
    assert.equal(end,5);
    assert.equal(long.previous,sent[0].turn);
    assert.equal(long.before,sent[0].historyHint.long.through);
    assert.doesNotMatch(JSON.stringify(long),/保留的正文|钟响|注入/);
    events.GENERATION_ENDED();
    const pending=client.fetch(generate,await arm());
    events.GENERATION_STOPPED();
    await assert.rejects(pending,{name:'AbortError'});
    assert.equal(sent.length,2);
});

test('客户端流式先解锁后渲染，只允许同一楼在收信时更新一次核对记录', async t=>{
    const {client,ctx,sent,events,arm}=await panelFixture(t);
    ctx.extensionSettings.agy_local={reuseMode:'dynamic'};
    const req=await arm({},true);
    // KOK can convert a streaming client request to a buffered inner call.
    req.body=JSON.stringify({...JSON.parse(req.body),stream:false});
    await client.fetch(generate,req);
    const message={is_user:false,mes:'收信前的完整正文'};
    ctx.chat.push(message);
    events.GENERATION_ENDED();
    message.mes='扩展处理后的正文';
    events.CHARACTER_MESSAGE_RENDERED(1);
    ctx.chat.push({is_user:true,mes:prompt});
    const next=await arm();
    const data=JSON.parse(next.body);
    data.messages.push({role:'assistant',content:message.mes},{role:'user',content:prompt});
    await client.fetch(generate,{...next,body:JSON.stringify(data)});
    assert.equal(sent[1].historyHint.long.previous,sent[0].turn);
});

test('面板默认原生，显式按账号保存选择，切换不重发也不改变已准备的手动轮次', async t => {
    const { client, ui, ctx, sent, events, arm, saves } = await panelFixture(t);
    const mode = ui['[data-mode]'];
    assert.equal(mode.value, 'native');
    assert.match(ui['[data-mode-hint]'].textContent, /用量/);
    const first = await arm();
    mode.value = 'text';
    mode.change({ isTrusted: true });
    assert.equal(ctx.extensionSettings.agy_local.kokMode, 'text');
    assert.equal(saves(), 1);
    assert.match(ui['[data-mode-hint]'].textContent, /不调用原生工具/);
    assert.equal(sent.length, 0);
    await client.fetch(generate, first);
    assert.equal((await client.fetch(generate, first)).status, 403);
    await client.fetch(generate, await arm());
    const stale = await arm();
    events.CHAT_CHANGED();
    assert.equal((await client.fetch(generate, stale)).status, 403);
    assert.deepEqual(sent.map(s => s.kokMode), ['native', 'text']);
});

test('手动生成到请求准备完成之间切换自定义地址或模型，本次请求不上送任何后端', async t => {
    const { client, ctx, sent, events, arm } = await panelFixture(t);
    for (const change of [{ custom_url: 'https://example.invalid/v1' }, { custom_model: 'another-model' }]) {
        const request = await arm(change);
        assert.equal(JSON.parse(request.body).__agyLocalCancelled, true);
        const response = await client.fetch(generate, request);
        assert.equal(response.status, 422);
        assert.match(await response.text(), /取消/);
        assert.equal(sent.length, 0);
        events.GENERATION_ENDED();
        Object.assign(ctx.chatCompletionSettings, { custom_url: address, custom_model: 'gemini-local' });
    }
    // A later wrapper can still take time preparing the request after SETTINGS_READY.
    const prepared = await arm();
    ctx.chatCompletionSettings.custom_model = 'late-switch';
    const rejected = await client.fetch(generate, prepared);
    assert.equal(rejected.ok, false);
    assert.match(await rejected.text(), /取消/);
    assert.equal(sent.length, 0);
    events.GENERATION_ENDED();
    ctx.chatCompletionSettings.custom_model = 'gemini-local';
    await client.fetch(generate, await arm());
    assert.deepEqual(sent.map(s => s.model), ['gemini-local']);
});

test('会话选项校验并冻结到手动轮次，容量告警、用量与本页统计可更新和清空', async t => {
    const { client, ctx, ui, sent, arm, saves } = await panelFixture(t);
    const change = (key, value) => {
        const input = ui['[data-' + key + ']'];
        input.value = value;
        input.change({ isTrusted: true });
    };
    ui['[data-clear]'].click();
    const first = await arm();
    change('maxRounds', '201');
    change('idleMinutes', '-1');
    client.confirm = () => false;
    change('overflow', 'split');
    assert.equal(saves(), 0);
    assert.equal(ui['[data-overflow]'].value, 'stop');
    client.confirm = () => true;
    change('overflow', 'compact');
    change('maxRounds', '99');
    change('idleMinutes', '60');
    assert.equal(saves(), 3);
    assert.equal(ctx.extensionSettings.agy_local.overflow, 'compact');
    await client.fetch(generate, first);
    await client.fetch(generate, await arm());
    assert.deepEqual(sent.map(({ settings: s }) => [s.maxRounds, s.idleMinutes, s.overflow]),
        [[48, 30, 'stop'], [99, 60, 'compact']]);
    assert.equal(ui['[data-meter]'].hidden, false);
    assert.equal(ui['[data-warning]'].hidden, false);
    assert.match(ui['[data-warning]'].textContent, /15%/);
    assert.ok(ui['[data-totals]'].children.some(el => el.textContent === '12'));
    assert.match(ui['[data-models]'].textContent, /active-model.*2 轮.*50/);
    assert.equal(ui['[data-recent]'].children.length, 2);
    for (let i=0; i<19; i++) await client.fetch(generate, await arm());
    assert.equal(ui['[data-recent]'].children.length, 20);
    assert.equal(ui['[data-seek]'].max, 19);
    assert.match(ui['[data-models]'].textContent, /active-model.*20 轮.*500/);
    assert.doesNotMatch(JSON.stringify(ui), /隐藏的正文|第二次钟响/);
    ui['[data-clear]'].click();
    assert.equal(ui['[data-meter]'].hidden, true);
    assert.equal(ui['[data-models]'].textContent, '');
    assert.equal(saves(), 3);
});

kokTest('KOK 仅封装输入时，单条消息后处理跳过工具，AGY 拒绝未封装的玩家原文', async t => {
    const { client, ctx, sent, arm } = await panelFixture(t);
    ctx.extensionSettings.keep_on_keeping_on = { input: true };
    ctx.chatCompletionSettings.custom_prompt_post_processing = 'single';
    const fetch = wrapFetch(client.fetch, origin, () => ctx.extensionSettings.keep_on_keeping_on, () => {}, () => ctx.chat);
    const response = await fetch(generate, await arm());
    assert.equal(response.ok, false);
    assert.match(await response.text(), /输入|封装/);
    assert.equal(sent.length, 0);
});

test('后台、无手动标记和不兼容选项在提交前拒绝，其他工具不交给驱动', async t => {
    const { fetch, calls, prompts } = setup(t, { mode: { input: true, output: true, background: true } });
    for (const extra of [{ type: 'quiet' }, { type: 'dry_run' }, { type: undefined }, { __agyLocal: undefined }]) {
        assert.equal((await fetch(generate, init(extra))).status, 403);
    }
    for (const extra of [{ n: 2 }, { enable_web_search: true }, { request_images: true }, { response_format: {} },
        { json_schema: {} }, { responseSchema: {} }, { responseMimeType: 'image/png' }, { __blueprint_tool_input: true }]) {
        assert.equal((await fetch(generate, init(extra))).status, 422);
    }
    assert.equal(calls.length, 0);
    const other = [{ type: 'function', function: { name: 'other' } }];
    assert.equal((await fetch(generate, init({ tools: other }))).status, 422);
    assert.equal(prompts.length, 0);
});

async function checkStreaming(t, input) {
    const { fetch, calls, prompts } = setup(t, { mode: { input } });
    await readReply(await fetch(generate, init({ stream: true })), true);
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0].options.body).messages.at(-1).role, input ? 'tool' : 'user');
    assert.ok(prompts[0].includes(prompt));
    assert.doesNotMatch(prompts[0], /kok_read_input|kok_emit_answer/);
}

test('无 KOK 时保持可见增量，正确解码跨分片的中文、换行和 emoji', t => checkStreaming(t, false));

kokTest('KOK 仅输入时保持可见增量，原生模式只向读取工具放入玩家原文，保留预填前后的尾注', async t => {
    await checkStreaming(t, true);
    const { fetch, calls, prompts } = setup(t, { mode: { input: true }, kokMode: 'native' });
    const messages = [...body().messages, { role: 'system', content: '第一条尾注' },
        { role: 'assistant', content: '固定预填' }, { role: 'system', content: '最后尾注' }];
    const response = await fetch(generate, init({ custom_prompt_post_processing: 'strict', stream: true, messages }));
    await readReply(response, true);
    const material = JSON.parse(JSON.parse(calls[0].options.body).messages.at(-1).content);
    assert.equal(material.input, prompt);
    assert.ok(!prompts[0].includes(prompt));
    assert.match(prompts[0], /第一条尾注[\s\S]+固定预填[\s\S]+最后尾注/);
});

kokTest('KOK 原版 wrapFetch 完整往返自动、强制、输入输出、沉浸和两种客户端传输', async t => {
    for (const strictOutput of [false, true]) for (const stream of [false, true]) {
        for (const immersion of [false, true]) {
            const mode = { input: true, output: true, immersion, strictOutput };
            const reply = marker(immersion ? { status: 'completed', content: answer } : { content: answer });
            const { fetch, prompts, calls, drafts, reports } = setup(t, { mode, reply });
            await readReply(await fetch(generate, init({ stream })), stream);
            assert.equal(calls.length, 1);
            const data = JSON.parse(calls[0].options.body);
            assert.equal(data.stream, stream && strictOutput);
            assert.equal(strictOutput ? data.tool_choice.function.name : data.tool_choice,
                strictOutput ? 'kok_emit_answer' : 'auto');
            assert.equal(data.messages.at(-1).role, 'tool');
            assert.match(prompts[0], /KOK_EMIT_1/);
            assert.ok(prompts[0].includes(prompt));
            assert.doesNotMatch(prompts[0], /kok_read_input|kok_emit_answer/);
            assert.match(reports.at(-1), /已提取工具结果/);
            assert.deepEqual(drafts, []);
        }
    }
});

kokTest('KOK 自动接受普通回复，强制拒绝无标记回复，沉浸模式拦截未完成草稿', async t => {
    const mode = { input: true, output: true };
    for (const stream of [false, true]) {
        const automatic = setup(t, { mode });
        await readReply(await automatic.fetch(generate, init({ stream })), stream);
        assert.match(automatic.reports.at(-1), /模型直接返回结果/);
        const strict = setup(t, { mode: { ...mode, strictOutput: true } });
        const failed = await strict.fetch(generate, init({ stream }));
        assert.equal(failed.ok, false);
        assert.doesNotMatch(await failed.text(), /雨停了|走吧/);
        assert.equal(strict.prompts.length, 1);
        for (const status of ['partial', 'unable']) {
            const blocked = setup(t, { mode: { ...mode, strictOutput: true, immersion: true },
                reply: marker({ status, content: answer }) });
            const response = await blocked.fetch(generate, init({ stream }));
            assert.equal(response.status, 422);
            assert.deepEqual(blocked.drafts, [answer]);
            assert.doesNotMatch(await response.text(), /雨停了|走吧/);
            assert.equal(blocked.prompts.length, 1);
        }
    }
});

kokTest('仅开启沉浸创作时仍交 KOK 检查，绝不提前向酒馆交付拦截稿', async t => {
    for (const input of [false, true]) {
        const mode = { input, immersion: true };
        const ok = setup(t, { mode });
        await readReply(await ok.fetch(generate, init({ stream: true })), true);
        assert.match(ok.notifications.join(' '), /整段校验中/);
        const reply = answer + '\n[[KOK_PARTIAL]]';
        const blocked = setup(t, { mode, reply });
        const result = await blocked.fetch(generate, init({ stream: true }));
        assert.equal(result.status, 422);
        assert.deepEqual(blocked.drafts, [reply]);
        assert.doesNotMatch(await result.text(), /雨停了|走吧|KOK_PARTIAL/);
    }
});

test('响应帧截断、错序、异常工具、错误和错误 MIME 均不伪造正常完成', async t => {
    const start = { event: 'start', buffered: true, output: true };
    const done = { event: 'done', answer: { content: '隐藏' } };
    for (const next of [
        () => ndjson([done]),
        () => ndjson([start], JSON.stringify(done)),
        () => ndjson([start, { event: 'text', delta: '隐藏' }]),
        () => ndjson([start, { event: 'done', answer: { tool_calls: [{ function: { name: 'other' } }] } }]),
        () => ndjson([start, { event: 'error', error: '失败' }]),
        () => ndjson([{ event: 'start', buffered: false, input: true, native: true }, { event: 'text', delta: '隐藏' }]),
        () => ndjson([{ event: 'start', buffered: false, output: true }, { event: 'text', delta: '隐藏' }]),
        () => Response.json({}),
    ]) {
        for (const stream of [false, true]) {
            const { fetch, calls } = setup(t, { next });
            const response = await fetch(generate, init({ stream }));
            const raw = await response.text();
            assert.match(raw, /"error"/);
            assert.doesNotMatch(raw, /\[DONE\]|隐藏|tool_calls/);
            assert.equal(response.status, 502);
            assert.equal(calls.length, 1);
        }
    }
});

test('普通流先出片段再报错、提前 EOF 或残帧时宿主读取失败，不能按正常结束处理', async t => {
    const metrics = { totalMs: 100 }, usage = { inputTokens: 42 };
    const fault = { event: 'error', error: '已达到输出上限。', metrics, usage };
    for (const tail of [JSON.stringify(fault) + '\n', '', '{"event":"done"']) {
        const seen = [];
        let upstream;
        const { intercept, calls, notifications } = setup(t, {
            observe: part => seen.push(part),
            next: () => new Response(new ReadableStream({
                start(sink) {
                    upstream = sink;
                    sink.enqueue(new TextEncoder().encode('{"event":"start","buffered":false}\n{"event":"text","delta":"半截正文"}\n'));
                },
            }), { headers: { 'Content-Type': 'application/x-ndjson' } }),
        });
        const response = await intercept(generate, init({ stream: true }));
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        assert.match((await reader.read()).value, /半截正文/);
        if (tail) upstream.enqueue(new TextEncoder().encode(tail));
        upstream.close();
        await assert.rejects(reader.read(), tail.endsWith('\n') ? /输出上限/ : /响应中断/);
        assert.deepEqual(seen.map(part => part.event), ['start', 'text', 'error']);
        assert.equal(seen.at(-1).error, notifications.at(-1));
        if (tail.endsWith('\n')) {
            assert.deepEqual(seen.at(-1).metrics, metrics);
            assert.deepEqual(seen.at(-1).usage, usage);
        }
        assert.doesNotMatch(JSON.stringify(seen), /半截正文/);
        assert.equal(calls.length, 1);
    }
});

test('发送前、等待响应和读取流时的取消均传给本地请求，停止后绝不重发', async t => {
    const before = setup(t);
    await assert.rejects(before.fetch(generate, init({}, AbortSignal.abort())), { name: 'AbortError' });
    await assert.rejects(before.fetch(status, init({}, AbortSignal.abort())), { name: 'AbortError' });
    assert.equal(before.calls.length, 0);
    const probe = new AbortController();
    await before.fetch(status, init({}, probe.signal));
    assert.equal(before.calls[0].options.signal, probe.signal);
    const cancelled = [];
    const deferred = setup(t, {
        observe: event => cancelled.push(event),
        mode: { input: true, output: true },
        next: (_, { signal }) => new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    });
    const client = new AbortController();
    const pending = deferred.fetch(generate, init({}, client.signal));
    assert.equal(deferred.controls.length, 1);
    client.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(deferred.controls[0].signal.aborted, true);
    assert.equal(deferred.calls.length, 1);
    assert.deepEqual(cancelled.map(p => [p.event, p.cancelled]), [['error', true]]);
    const reading = setup(t, {
        next: (_, { signal }) => new Response(new ReadableStream({
            start(sink) {
                sink.enqueue(new TextEncoder().encode('{"event":"start","buffered":false}\n{"event":"text","delta":"片段"}\n'));
                signal.addEventListener('abort', () => sink.error(signal.reason), { once: true });
            },
        }), { headers: { 'Content-Type': 'application/x-ndjson' } }),
    });
    const reader = (await reading.fetch(generate, init({ stream: true }))).body.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /片段/);
    await reader.cancel();
    assert.equal(reading.controls[0].signal.aborted, true);
    assert.equal(reading.calls.length, 1);
});
