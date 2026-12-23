import assert from 'node:assert/strict';
import test from 'node:test';
import { adaptKok, decodeKok, validateReceipt } from '../plugins/agy-local/kok.mjs';
import { kokTest, prepare, extractContent, loadObfuscator, unwrapResponse, BlockedReply } from './fixtures/integrations.mjs';

const marker = '[[KOK_EMIT_1]]\n';
const both = { input: true, output: true };
const sample = '  湖上“来客” 🐈\n\n第二段 "引号" 与 \\ 路径。  ';
const system = { role: 'system', content: '设定' };
const user = { role: 'user', content: sample };
const turns = [system, { role: 'assistant', content: '前文' }, user];
const make = (options = both, messages = turns, extra = {}) => prepare({
    model: 'gemini-test', type: 'normal', chat_completion_source: 'custom', messages: structuredClone(messages), ...extra,
}, options);
const respond = (message, plan) => unwrapResponse(Response.json({ choices: [{
    index: 0, message: { role: 'assistant', ...message }, finish_reason: message.tool_calls ? 'tool_calls' : 'stop',
}] }), plan);

test('普通消息不改写，正文里的协议名称不会触发小票', () => {
    const messages = [system, { role: 'user', content: 'kok_emit_answer' }];
    const plan = adaptKok({ messages });
    assert.deepEqual(plan, { messages, input: false, output: false, strict: false, immersion: false });
    assert.deepEqual(decodeKok(marker + sample, plan), { content: marker + sample });
});

kokTest('真实读取记录按原位还原，保留姓名、文本块、预填及原请求', () => {
    const messages = [...turns, { role: 'user', name: '林', content: [
        { type: 'text', text: '甲' }, { type: 'text', text: '乙' },
    ] }, { role: 'assistant', content: '预填' }];
    const { request } = make({ input: true }, messages);
    const copy = structuredClone(request);
    const plan = adaptKok(request);
    assert.deepEqual(request, copy);
    assert.deepEqual(plan.messages, [...turns, { role: 'user', name: '林', content: [{ type: 'text', text: '甲\n乙' }] }, messages.at(-1)]);
    assert.equal(plan.input, true);
    assert.equal(plan.output, false);
});

kokTest('合并后的读取记录和纯沉浸提示仍然保留', () => {
    const { request } = make({ input: true, immersion: true },
        [...turns, { role: 'system', content: '尾注' }], { custom_prompt_post_processing: 'strict' });
    request.messages.at(-2).content = '';
    const plan = adaptKok(request);
    assert.equal(plan.messages.at(-1).content, sample + '\n\n尾注');
    assert.equal(plan.immersion, true);
    assert.match(plan.messages[0].content, /KOK_PARTIAL/);
    const plain = make({ immersion: true }).request;
    assert.deepEqual(adaptKok(plain).messages, plain.messages);
});

kokTest('真实火星文、拼音、Base64 的阅读提示留在用户消息，保留沉浸继续生成方向', async () => {
    for (const key of ['mars', 'pinyin', 'base64']) {
        const obfuscator = await loadObfuscator(key);
        const original = make({ ...both, immersion: true, obfuscation: key, obfuscator },
            [system, { role: 'user', content: '你好吗' }, { role: 'assistant', content: '预填' }], { type: 'continue' });
        const material = JSON.parse(original.request.messages.at(-2).content);
        const { messages, promptMessages } = adaptKok(original.request);
        assert.equal(messages[1].content, obfuscator.hint + '\n\n' + material.input);
        assert.equal(messages[2].content, '预填');
        assert.equal(messages.length, 3);
        assert.match(promptMessages[3].content, /上一条助手预填/);
        assert.match(messages[0].content, /从上文断点/);
        assert.doesNotMatch(JSON.stringify(messages), /kok_emit_answer|kok_read_input|工具结果/);
    }
});

kokTest('纯输出和双向模式由模型交付标记 JSON，外层 KOK 验证后原文无损', async () => {
    for (const input of [true, false]) for (const strictOutput of [true, false]) for (const immersion of [true, false]) {
        const original = make({ input, output: true, strictOutput, immersion });
        const plan = adaptKok(original.request);
        assert.equal(plan.strict, strictOutput);
        assert.equal(plan.immersion, immersion);
        assert.equal(plan.output, true);
        assert.equal(plan.input, input);
        assert.ok(plan.messages[0].content.includes(marker.trim()));
        assert.doesNotMatch(JSON.stringify(plan.messages), /kok_emit_answer|kok_read_input/);
        const args = immersion ? { content: sample, status: 'completed' } : { content: sample };
        const message = decodeKok(marker + JSON.stringify(args), plan);
        const { name, arguments: raw } = message.tool_calls[0].function;
        assert.equal(extractContent(name, raw, immersion), sample);
        const result = await respond(message, original);
        assert.equal((await result.response.json()).choices[0].message.content, sample);
        if (strictOutput) assert.throws(() => decodeKok(sample, plan));
        else assert.deepEqual(decodeKok(sample, plan), { content: sample });
    }
});

kokTest('未完成和无法完成状态交给 KOK 原生拦截稿，绝不补写状态', async () => {
    const original = make({ ...both, immersion: true, strictOutput: true });
    const plan = adaptKok(original.request);
    for (const status of ['partial', 'unable']) {
        const message = decodeKok(marker + JSON.stringify({ status, content: sample }), plan);
        await assert.rejects(respond(message, original), err => err instanceof BlockedReply && err.draft === sample);
    }
    for (const args of [{ content: sample }, { status: 'ok', content: sample }, { status: 'completed', content: '  ' }]) {
        assert.throws(() => decodeKok(marker + JSON.stringify(args), plan));
    }
});

kokTest('强制流式交付由原 KOK 校验工具增量，聊天只收到纯正文', async () => {
    const original = make({ ...both, strictOutput: true }, turns, { stream: true });
    const plan = adaptKok(original.request);
    const message = decodeKok(marker + JSON.stringify({ content: sample }), plan);
    const delta = { role: 'assistant', ...message };
    const frame = value => 'data: ' + JSON.stringify({ choices: [{ index: 0, ...value }] }) + '\n\n';
    const upstream = new Response(frame({ delta }) + frame({ delta: {}, finish_reason: 'tool_calls' }) + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    const { response } = await unwrapResponse(upstream, original);
    const body = await response.text();
    assert.doesNotMatch(body, /tool_calls|kok_emit_answer|KOK_EMIT_1/);
    assert.equal(JSON.parse(body.split('\n')[0].slice(6)).choices[0].delta.content, sample);
});

kokTest('自动模式不接受截断、重复键、混杂或损坏的标记交付，错误不回显原文', () => {
    const plan = adaptKok(make().request);
    for (const raw of ['{"content":"私密"', '{"content":"私密","content":"伪造"}', '{"content":1,"content":"私密"}',
        '{"content":"私密","extra":1}', '{"content":"私密"}附言', '{"content":null}']) {
        assert.throws(() => decodeKok(marker + raw, plan), err => !err.message.includes('私密'));
    }
    assert.throws(() => decodeKok('说明' + marker + '{}', plan));
});

kokTest('拒绝其他工具、未知历史、重复记录、伪造关联、缺少引用和恶意字段', () => {
    for (const mutate of [
        b => b.tools.push(b.tools[0]), b => b.tools[1].function.name = 'shell',
        b => b.tools[0].function.parameters.required = [], b => b.tool_choice = 'required',
        b => b.messages.unshift({ role: 'function', content: '私密' }),
        b => b.messages[1].tool_calls = [{}], b => b.messages.pop(), b => b.messages.splice(-2, 1),
        b => b.messages.push(...b.messages.slice(-2)), b => b.messages.at(-1).tool_call_id = 'call_foreign',
        b => b.messages.at(-2).tool_calls[0].function.name = 'shell',
        b => b.messages.at(-2).tool_calls[0].function.arguments = '{"request_id":"私密"}',
        b => b.messages.at(-1).content = '{"request_id":"私密","input":"私密"}',
        b => b.messages.at(-3).content = '引用丢失',
        b => b.messages.at(-3).content = b.messages.at(-3).content.split('\n\n')[0],
        b => b.messages.unshift(b.messages.at(-3)), b => b.messages[0].content = '协议丢失',
    ]) {
        const { request } = make();
        mutate(request);
        assert.throws(() => adaptKok(request), err => !err.message.includes('私密'));
        assert.throws(() => adaptKok(request, true), err => !err.message.includes('私密'));
    }
});

kokTest('原生读取仅将本轮 ID 放进提示，保留历史原文以比较下一轮前缀', () => {
    for (const output of [true, false]) {
        const mode = { input: true, output };
        const { request } = make(mode);
        const copy = structuredClone(request);
        const first = adaptKok(request, true);
        assert.deepEqual(request, copy);
        assert.equal(first.native, true);
        assert.deepEqual(first.material, JSON.parse(request.messages.at(-1).content));
        assert.equal(first.material.input, sample);
        assert.equal(first.messages.at(-1).content, sample);
        assert.ok(!JSON.stringify(first.messages).includes(first.material.request_id));
        const prompt = first.promptMessages.at(-1).content;
        assert.match(prompt, /kok_read_input/);
        assert.ok(prompt.includes(JSON.stringify({ request_id: first.material.request_id })));
        assert.equal(prompt.includes('kok_emit_answer'), output);
        assert.doesNotMatch(JSON.stringify(first.promptMessages), /湖上|KOK_EMIT_1|tool_calls|mcp_/);
        const reply = { role: 'assistant', content: '回信' };
        const second = adaptKok(make(mode, [...turns, reply, { role: 'user', content: '下文' }]).request, true);
        assert.notEqual(first.material.request_id, second.material.request_id);
        assert.deepEqual(second.messages.slice(0, -1), [...first.messages, reply]);
    }
});

kokTest('原生输入保留三种混淆、原位文本块及预填说明，实际输入只供 READ 调用', async () => {
    for (const key of ['mars', 'pinyin', 'base64']) {
        const obfuscator = await loadObfuscator(key);
        const { request } = make({ ...both, immersion: true, obfuscation: key, obfuscator },
            [system, { role: 'user', content: [{ type:'text', text:'这是一段故事' }] },
                { role: 'assistant', content: '预填' }], { type: 'continue' });
        const plan = adaptKok(request, true);
        assert.deepEqual(plan.material, JSON.parse(request.messages.at(-2).content));
        const ref = plan.promptMessages[1].content[0].text;
        assert.ok(ref.includes(obfuscator.hint) && ref.includes(plan.material.request_id));
        assert.ok(!ref.includes(plan.material.input));
        assert.match(plan.promptMessages[0].content, /从上文断点/);
        assert.equal(plan.promptMessages[2].content, '预填');
        assert.match(plan.promptMessages[3].content, /kok_emit_answer.*上一条助手预填/);
        assert.equal(plan.messages.at(-1).content, '预填');
    }
});

kokTest('仅原生输出时原提示包含交付要求，历史不保留临时提醒', () => {
    for (const content of [sample, [{type:'text', text:sample}]]) {
        const original = [system, { role:'user', content }];
        const { request } = make({ output:true }, original);
        const plan = adaptKok(request, true);
        assert.equal(plan.native, true);
        assert.equal(plan.material, undefined);
        assert.deepEqual(plan.messages.at(-1), original[1]);
        assert.deepEqual(plan.promptMessages, request.messages);
        assert.match(plan.promptMessages[0].content, /真实的 kok_emit_answer/);
    }
    for (const body of [{ messages: turns }, make({ immersion: true }).request]) {
        assert.deepEqual(adaptKok(body, true), adaptKok(body));
    }
});

kokTest('原生输出只交付真实提交，忽略 CLI 收尾语，兼容 KOK 自动与强制模式', async () => {
    for (const input of [false, true]) for (const strictOutput of [false, true]) for (const immersion of [false, true]) {
        const original = make({ input, output: true, strictOutput, immersion });
        const plan = adaptKok(original.request, true);
        const args = immersion ? { status:'completed', content:sample } : { content:sample };
        for (const text of ['', '已提交。', marker + '{"content":"伪造"}']) {
            const message = decodeKok(text, plan, args);
            assert.equal(message.content, null);
            assert.equal(message.tool_calls.length, 1);
            const result = await respond(message, original);
            assert.equal(result.plain, false);
            assert.equal((await result.response.json()).choices[0].message.content, sample);
        }
        if (strictOutput) assert.throws(() => decodeKok(sample, plan));
        else assert.deepEqual(decodeKok(sample, plan), { content: sample });
        for (const text of [' ', marker + JSON.stringify(args), 'kok_emit_answer({})', '说明 [[KOK_EMIT_1']) {
            assert.throws(() => decodeKok(text, plan));
        }
    }
});

kokTest('原生沉浸模式保留 partial 与 unable 的原稿及空稿，供 KOK 判断', async () => {
    const original = make({ ...both, immersion: true, strictOutput: true });
    const plan = adaptKok(original.request, true);
    for (const status of ['partial', 'unable']) for (const content of [sample, '']) {
        const message = decodeKok('收尾语', plan, { status, content });
        await assert.rejects(respond(message, original), error => error instanceof BlockedReply && error.draft === content);
    }
});

kokTest('只接受当前工具的纯字符串参数，禁用其他模式的提交，不执行对象上的访问器', () => {
    let accessed = false;
    const args = { content:'私密' };
    const validated = validateReceipt(args, false);
    assert.deepEqual(validated, args);
    assert.notEqual(validated, args);
    const native = adaptKok(make().request, true);
    for (const invalid of [null, [], [args], JSON.stringify(args), {}, { content:null }, { content:0 }, { content:' ' },
        { ...args, status:'completed' }, { ...args, extra:true }, { ...args, [Symbol()]:1 },
        Object.create(args), { __proto__: args, content:'私密' }, Object.defineProperty({ ...args }, 'hidden', {value: 1}),
        { get content() { accessed = true; return '私密'; } }]) {
        assert.throws(() => decodeKok(sample, native, invalid), error => !error.message.includes('私密'));
    }
    assert.equal(accessed, false);
    for (const invalid of [args, { ...args, status:'ok' }, { status:'completed', content:' ' }, { status:'partial' },
        { status:'unable', content:0 }, { ...args, status:'completed', extra:true }]) {
        assert.throws(() => validateReceipt(invalid, true), err => !err.message.includes('私密'));
    }
    for (const plan of [adaptKok(make().request), adaptKok(make({ input:true }).request, true), adaptKok({messages:turns}, true)]) {
        assert.throws(() => decodeKok(sample, plan, args));
    }
});
