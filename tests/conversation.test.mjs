import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Conversation, UserError } from '../plugins/agy-local/conversation.mjs';
import { kokTest, prepare, unwrapResponse, BlockedReply } from './fixtures/integrations.mjs';

const scope = randomUUID();
const initial = [{ role: 'system', content: '初始设定' }, { role: 'user', content: '第一封信' }];
const next = (messages = initial, reply = '回信', content = '第二封信') =>
    [...messages, { role: 'assistant', content: reply }, { role: 'user', content }];
const request = (extra = {}) => ({
    type: 'normal', turn: randomUUID(), scope, model: 'agy-default',
    actor: '甲', player: '乙', chat_completion_source: 'custom',
    messages: structuredClone(initial), ...extra,
});
const kok = (extra = {}, mode = {}) => prepare(request(extra),
    { input: true, output: true, strictOutput: true, immersion: true, ...mode });
const nativeKok = (extra, mode) => kok({ kokMode: 'native', stream: true, ...extra }, mode).request;
const envelope = (status, content) => '[[KOK_EMIT_1]]\n' + JSON.stringify({ status, content });
const userError = status => err => err instanceof UserError && err.status === status;

class FakeDriver {
    opened = [];
    sent = [];
    closed = [];
    chunks = ['回', '信'];
    stopReason = 'end_turn';
    models = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];

    async open({ model, signal, kok }) {
        signal.throwIfAborted();
        const id = 's' + this.opened.length;
        this.opened.push({ id, model, kok });
        return { id, currentModel: model || 'a', models: this.models };
    }
    async send(id, prompt, { signal, onText, material }) {
        signal.throwIfAborted();
        this.sent.push({ id, prompt, material });
        for (const chunk of this.chunks) onText(chunk);
        if (this.wait) await this.wait(signal);
        return { text: this.chunks.join(''), stopReason: this.stopReason, usage: { inputTokens: 13 },
            read: this.read, receipt: this.receipt };
    }
    async close(id) {
        this.closed.push(id);
    }
}

function fixture(t, processMessages) {
    const driver = new FakeDriver();
    const conversation = new Conversation(driver, undefined, processMessages);
    t.after(() => conversation.reset());
    async function run(body, events = [], signal = new AbortController().signal) {
        await conversation.run(body, signal, event => events.push(event));
        return events;
    }
    return { driver, conversation, run };
}

test('模型查询复用未发送的会话，首次发送按指定模型选用或换新', async t => {
    for (const model of ['agy-default', 'a', 'b']) {
        const { driver, conversation, run } = fixture(t);
        const { signal } = new AbortController();
        assert.deepEqual(await conversation.models(signal), driver.models);
        assert.deepEqual(await conversation.models(signal), driver.models);
        assert.equal(driver.opened.length, 1);
        const [start] = await run(request({ model }));
        assert.equal(start.model, model === 'b' ? 'b' : 'a');
        assert.equal(start.reuse, false);
        assert.equal(driver.opened.length, model === 'b' ? 2 : 1);
        assert.deepEqual(driver.closed, model === 'b' ? ['s0'] : []);
    }
});

test('首轮全量，精确包含已接收回复才发增量，漏掉或改写历史后重建', async t => {
    const { driver, run } = fixture(t);
    const [start, done] = await run(request());
    assert.equal(start.buffered, true);
    assert.equal(start.reuse, false);
    assert.deepEqual(done.answer, { content: '回信' });
    assert.deepEqual(done.usage, { inputTokens: 13 });
    assert.match(driver.sent[0].prompt, /初始设定[\s\S]+第一封信/);
    assert.equal((await run(request({ messages: next() })))[0].reuse, true);
    assert.equal(driver.sent[1].id, driver.sent[0].id);
    assert.match(driver.sent[1].prompt, /第二封信/);
    assert.doesNotMatch(driver.sent[1].prompt, /初始设定|第一封信|回信/);
    const edited = next(next(), '人工修改', '第三封信');
    assert.equal((await run(request({ messages: edited })))[0].reuse, false);
    assert.match(driver.sent[2].prompt, /初始设定[\s\S]+人工修改[\s\S]+第三封信/);
    assert.equal((await run(request({ messages: [...edited, { role: 'user', content: '上轮未入聊' }] })))[0].reuse, false);
    assert.deepEqual(driver.closed, ['s0', 's1']);
});

test('角色、用户、模型、聊天切换及重生成、滑动候选均从新会话开始', async t => {
    for (const change of [{ actor: '丙' }, { player: '丁' }, { model: 'b' }, { scope: randomUUID() },
        { type: 'regenerate' }, { type: 'swipe' }]) {
        const { driver, run } = fixture(t);
        await run(request());
        const [start] = await run(request({ ...change, messages: next() }));
        assert.equal(start.reuse, false);
        assert.deepEqual(driver.closed, ['s0']);
        assert.match(driver.sent[1].prompt, /初始设定/);
    }
});

test('单个会话第 48 轮后重建，历史仍然完整', async t => {
    const { driver, run } = fixture(t);
    let messages = initial;
    for (let i = 1; i <= 49; i++) {
        const [start] = await run(request({ messages }));
        assert.equal(start.reuse, i > 1 && i <= 48);
        messages = next(messages, '回信', '新增' + i);
    }
    assert.deepEqual(driver.closed, ['s0']);
    assert.match(driver.sent[48].prompt, /初始设定[\s\S]+新增48/);
});

test('续写摘要按拼合后的上文核对，代写用户发言后立即关闭会话', async t => {
    const { driver, run } = fixture(t);
    const messages = [...initial, { role: 'assistant', content: '上文' }];
    await run(request({ messages, type: 'continue' }));
    assert.match(driver.sent[0].prompt, /从最后的断点继续/);
    assert.equal((await run(request({ messages: next(initial, '上文回信') })))[0].reuse, true);
    await run(request({ type: 'impersonate' }));
    assert.match(driver.sent[2].prompt, /代写用户/);
    assert.deepEqual(driver.closed, ['s0', 's1']);
});

test('普通流按序发送增量，结束事件不再重复正文，重复轮次不会再次发送', async t => {
    const { driver, run } = fixture(t);
    const body = request({ stream: true });
    const events = await run(body);
    assert.deepEqual(events.map(e => e.event), ['start', 'text', 'text', 'done']);
    assert.equal(events[0].buffered, false);
    assert.deepEqual(events.filter(e => e.event === 'text').map(e => e.delta), driver.chunks);
    assert.equal(events.at(-1).answer, undefined);
    await assert.rejects(run(structuredClone(body)), userError(409));
    assert.equal(driver.sent.length, 1);
});

test('忙时不排队，取消后关闭会话，已取消轮次不重发，未受理的可重新提交', async t => {
    const { driver, run } = fixture(t);
    const controller = new AbortController();
    const first = request({ stream: true });
    const second = request();
    const events = [];
    let started;
    const entered = new Promise(resolve => { started = resolve; });
    driver.wait = signal => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        started();
    });
    const pending = run(first, events, controller.signal);
    await entered;
    await assert.rejects(run(second), userError(409));
    assert.equal(driver.sent.length, 1);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.ok(!events.some(e => e.event === 'done'));
    assert.deepEqual(driver.closed, ['s0']);
    await assert.rejects(run(first), userError(409));
    driver.wait = null;
    assert.equal((await run(second))[0].reuse, false);
    assert.equal(driver.sent.length, 2);
});

test('驱动返回时已被停止或未正常结束，不能提交并复用', async t => {
    for (const stop of ['cancel', 'max_tokens', 'refusal']) {
        const { driver, run } = fixture(t);
        const controller = new AbortController();
        if (stop === 'cancel') driver.wait = () => controller.abort();
        else driver.stopReason = stop;
        const events = [];
        await assert.rejects(run(request(), events, controller.signal),
            stop === 'cancel' ? { name: 'AbortError' } : userError(422));
        assert.deepEqual(events.map(e => e.event), ['start']);
        assert.deepEqual(driver.closed, ['s0']);
        assert.equal(driver.sent.length, 1);
    }
});

test('拒绝过长 UTF-8、无效消息、附件、非主聊天及未知工具，校验失败不启动驱动', async t => {
    const { driver, run } = fixture(t);
    const body = request({ messages: [{ role: 'user', content: '字'.repeat(63000) }] });
    await assert.rejects(run(body), err => userError(422)(err) && /188000/.test(err.message));
    for (const invalid of [{ scope: '' }, { turn: '' }, { turn: [randomUUID()] }, { model: ' ' },
        { model: 'a\nb' }, { type: 'quiet' },
        { messages: [] }, { messages: [{ role: 'user', content: ' ' }] },
        { messages: [{ role: 'user', content: [{ type: 'image_url' }] }] },
        { tools: [{ type: 'function', function: { name: 'other' } }] }]) {
        await assert.rejects(run(request(invalid)), userError(422));
    }
    assert.equal(driver.opened.length, 0);
    assert.equal(driver.sent.length, 0);
    await run(request({ turn: body.turn, messages: [{ role: 'user', content: [{ type: 'text', text: '短句' }] }] }));
    assert.match(driver.sent[0].prompt, /短句/);
});

kokTest('酒馆后处理只见已还原的输入，后处理改变历史时重新发送全量', async t => {
    const { driver, run } = fixture(t, (messages, body) => {
        assert.ok(messages.every(m => typeof m.content === 'string' && !m.tool_calls && m.role !== 'tool'));
        assert.equal(messages[1].content, '第一封信');
        return messages.map(m => m.role === 'system' ? { ...m, content: m.content + body.suffix } : m);
    });
    const options = { output: false, immersion: false };
    await run(kok({ suffix: '初稿' }, options).request);
    const [start] = await run(kok({ messages: next(), suffix: '定稿' }, options).request);
    assert.equal(start.reuse, false);
    assert.match(driver.sent[1].prompt, /初始设定定稿/);
    assert.doesNotMatch(driver.sent[1].prompt, /初稿/);
});

kokTest('KOK 严格输出在接收完成前不发正文，复用依据是解包后的可见文本', async t => {
    const { driver, run } = fixture(t);
    driver.chunks = ['[[KOK_EMIT_1]]\n', '{"status":"completed","content":"回信"}'];
    const first = kok({ stream: true });
    const events = await run(first.request);
    assert.deepEqual(events.map(e => e.event), ['start', 'done']);
    assert.equal(events[0].buffered, true);
    assert.equal(events[1].blocked, false);
    assert.match(driver.sent[0].prompt, /第一封信/);
    assert.doesNotMatch(driver.sent[0].prompt, /kok_read_input|kok_emit_answer/);
    const fn = events[1].answer.tool_calls[0].function;
    assert.equal(fn.name, 'kok_emit_answer');
    assert.deepEqual(JSON.parse(fn.arguments), { status: 'completed', content: '回信' });
    const second = kok({ messages: next() });
    assert.equal((await run(second.request))[0].reuse, true);
    assert.match(driver.sent[1].prompt, /第二封信/);
    assert.doesNotMatch(driver.sent[1].prompt, /第一封信/);
});

kokTest('KOK 未完成草稿交回原生拦截，严格模式不把普通文本转换为成功', async t => {
    const { driver, run } = fixture(t);
    for (const status of ['partial', 'unable']) {
        const original = kok();
        driver.chunks = [envelope(status, '拦截稿')];
        const [start, done] = await run(original.request);
        assert.equal(start.reuse, false);
        assert.equal(done.blocked, true);
        assert.equal(driver.closed.length, driver.opened.length);
        const response = Response.json({ choices: [{
            index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', ...done.answer },
        }] });
        await assert.rejects(unwrapResponse(response, original),
            err => err instanceof BlockedReply && err.draft === '拦截稿');
    }
    const events = [];
    driver.chunks = ['无状态的普通正文'];
    await assert.rejects(run(kok({ stream: true }).request, events), userError(422));
    assert.deepEqual(events.map(e => e.event), ['start']);
    assert.equal(driver.closed.length, driver.opened.length);
});

kokTest('原生双工具使用独立会话，提示只含本轮读取引用，增量依据提交正文', async t => {
    const { driver, conversation, run } = fixture(t);
    await conversation.models(new AbortController().signal);
    driver.read = true;
    driver.receipt = { status: 'completed', content: '回信' };
    driver.chunks = ['工具执行中', '提交成功'];
    const first = nativeKok();
    const events = await run(first);
    assert.deepEqual(events.map(e => e.event), ['start', 'done']);
    const [start, done] = events;
    assert.equal(start.native, true);
    assert.equal(start.buffered, true);
    assert.equal(done.read, true);
    assert.equal(done.submitted, true);
    assert.deepEqual(JSON.parse(done.answer.tool_calls[0].function.arguments), driver.receipt);
    assert.doesNotMatch(JSON.stringify(events), /第一封信|工具执行中|提交成功/);
    assert.deepEqual(driver.closed, ['s0']);
    assert.equal(driver.opened[0].kok, undefined);
    assert.deepEqual(driver.opened[1].kok, { input: true, output: true, immersion: true });
    const a = driver.sent[0];
    assert.deepEqual(a.material, JSON.parse(first.messages.at(-1).content));
    assert.ok(a.prompt.includes(a.material.request_id));
    assert.match(a.prompt, /初始设定/);
    assert.match(a.prompt, /kok_read_input[\s\S]+kok_emit_answer/);
    assert.doesNotMatch(a.prompt, /第一封信|KOK_EMIT_1/);

    driver.chunks = [];
    const second = await run(nativeKok({ messages: next() }));
    assert.equal(second[0].reuse, true);
    assert.equal(second[1].submitted, true);
    const b = driver.sent[1];
    assert.equal(a.id, b.id);
    assert.equal(b.material.input, '第二封信');
    assert.notEqual(a.material.request_id, b.material.request_id);
    assert.ok(b.prompt.includes(b.material.request_id) && !b.prompt.includes(a.material.request_id));
    assert.doesNotMatch(b.prompt, /初始设定|第一封信|第二封信|回信|提交成功/);
    const edited = next(next(), '手动修改', '第三封信');
    assert.equal((await run(nativeKok({ messages: edited })))[0].reuse, false);
    assert.match(driver.sent[2].prompt, /初始设定[\s\S]+手动修改/);
    assert.doesNotMatch(driver.sent[2].prompt, /第三封信/);
});

kokTest('原生读取必须有驱动确认，文字、提交和非布尔标志都不能替代 READ', async t => {
    const { driver, run } = fixture(t);
    driver.chunks = ['我已执行 kok_read_input'];
    for (const output of [false, true]) for (const read of [undefined, false, 'true']) {
        driver.read = read;
        driver.receipt = output ? { status: 'completed', content: '回信' } : undefined;
        const events = [];
        await assert.rejects(run(nativeKok({}, { output, immersion: output }), events),
            error => userError(422)(error) && /读取/.test(error.message));
        assert.deepEqual(events.map(e => e.event), ['start']);
        assert.equal(driver.closed.length, driver.opened.length);
    }
    driver.chunks = ['回信'];
    driver.receipt = undefined;
    driver.read = true;
    const [start, done] = await run(nativeKok({}, { output: false, immersion: false }));
    assert.equal(start.buffered, true);
    assert.equal(done.read, true);
    assert.equal(done.submitted, false);
    assert.deepEqual(done.answer, { content: '回信' });
    assert.doesNotMatch(driver.sent.at(-1).prompt, /第一封信|kok_emit_answer/);
});

kokTest('原生严格模式拒绝文字冒充，自动模式只允许普通正文回退且不重试', async t => {
    const { driver, run } = fixture(t);
    const mode = { input: false, strictOutput: false };
    const [start, done] = await run(nativeKok({}, mode));
    assert.equal(start.native, true);
    assert.equal(done.read, false);
    assert.equal(done.submitted, false);
    assert.deepEqual(done.answer, { content: '回信' });
    assert.equal(driver.sent[0].material, undefined);
    assert.match(driver.sent[0].prompt, /第一封信/);
    assert.doesNotMatch(driver.sent[0].prompt, /kok_read_input|KOK_EMIT_1/);
    for (const [strictOutput, text] of [[true, '回信'], [true, envelope('completed', '假提交')],
        [false, envelope('completed', '假提交')], [false, 'kok_emit_answer({})']]) {
        const events = [];
        driver.chunks = [text];
        const count = driver.sent.length;
        await assert.rejects(run(nativeKok({ messages: next() }, { ...mode, strictOutput }), events), userError(422));
        assert.deepEqual(events.map(e => e.event), ['start']);
        assert.equal(driver.sent.length, count + 1);
        assert.equal(driver.closed.at(-1), driver.sent.at(-1).id);
    }
});

kokTest('相同聊天切换原生、文本、工具组合与沉浸参数均重建，关闭 KOK 恢复普通流', async t => {
    const { driver, run } = fixture(t);
    let messages = initial;
    for (const [kokMode, input, output, immersion] of [
        ['native', true, true, true], ['text', true, true, true], ['native', true, true, true],
        ['native', true, true, false], ['native', false, true, false], ['native', true, false, false],
    ]) {
        const native = kokMode === 'native';
        driver.read = native && input;
        driver.receipt = native && output ? { content: '回信', ...(immersion && { status: 'completed' }) } : undefined;
        driver.chunks = [native ? '回信' : envelope('completed', '回信')];
        const [start] = await run(nativeKok({ messages, kokMode }, { input, output, immersion }));
        assert.equal(start.reuse, false);
        assert.equal(start.native, native);
        assert.deepEqual(driver.opened.at(-1).kok, native ? { input, output, immersion } : undefined);
        const { prompt, material } = driver.sent.at(-1);
        assert.equal(Boolean(material), native && input);
        assert.equal(prompt.includes('[[KOK_EMIT_1]]'), !native);
        assert.match(prompt, /初始设定/);
        messages = next(messages);
    }
    driver.read = undefined;
    const events = await run(request({ kokMode: 'native', stream: true, messages }));
    assert.equal(driver.opened.at(-1).kok, undefined);
    assert.equal(events[0].native, false);
    assert.deepEqual(events.map(e => e.event), ['start', 'text', 'done']);
    assert.equal(driver.closed.length, driver.opened.length - 1);
    await assert.rejects(run(request({ kokMode: 'unsupported' })), userError(422));
});

kokTest('原生输入及提示合并计算 UTF-8 字节，超限时不启动驱动', async t => {
    const { driver, run } = fixture(t);
    for (const [system, input] of [['设定', '字'.repeat(63000)], ['设'.repeat(33000), '字'.repeat(32000)],
        ['设定', '\\'.repeat(96000)]]) {
        const messages = [{ role: 'system', content: system }, { role: 'user', content: input }];
        await assert.rejects(run(nativeKok({ messages })), err => userError(422)(err) && /188000/.test(err.message));
    }
    assert.equal(driver.opened.length, 0);
    assert.equal(driver.sent.length, 0);
});

kokTest('中途取消及异常结束丢弃迟到的原生提交，同一轮不重发', async t => {
    for (const stop of ['cancel', 'max_tokens']) {
        const { driver, run } = fixture(t);
        const controller = new AbortController();
        const first = nativeKok();
        driver.read = true;
        driver.receipt = { status: 'completed', content: '迟到的正文' };
        if (stop === 'cancel') driver.wait = () => controller.abort();
        else driver.stopReason = stop;
        const events = [];
        await assert.rejects(run(first, events, controller.signal),
            stop === 'cancel' ? { name: 'AbortError' } : userError(422));
        assert.deepEqual(events.map(e => e.event), ['start']);
        assert.deepEqual(driver.closed, ['s0']);
        await assert.rejects(run(first), userError(409));
        assert.equal(driver.sent.length, 1);
        driver.wait = null;
        driver.stopReason = 'end_turn';
        driver.receipt = { status: 'partial', content: '本轮草稿' };
        const [start, done] = await run(nativeKok({ messages: next(initial, '迟到的正文') }));
        assert.equal(start.reuse, false);
        assert.equal(done.blocked, true);
        assert.deepEqual(JSON.parse(done.answer.tool_calls[0].function.arguments), driver.receipt);
        assert.deepEqual(driver.closed, ['s0', 's1']);
    }
});
