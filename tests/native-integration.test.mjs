import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { kokTest, wrapFetch } from './fixtures/integrations.mjs';
import { Conversation } from '../plugins/agy-local/conversation.mjs';
import { AcpDriver } from '../plugins/agy-local/driver.mjs';
import { address, connect, endpoint } from '../public/scripts/extensions/third-party/agy-local/transport.js';

const peer = fileURLToPath(new URL('./fixtures/native-acp.mjs', import.meta.url));

test('原生工具调用失败或中继断开时立即取消正在等待的 ACP 提示，不重发', async t => {
    for (const [scenario,code,reason] of [
        ['bad-read','ACP_KOK_INVALID','wrong_id'],
        ['disconnect','ACP_KOK_SETUP','disconnected'],
    ]) {
        const children = [];
        const driver = new AcpDriver({
            executable: process.execPath, requestTimeoutMs: 10000, promptTimeoutMs: 3000,
            spawn(exe, _args, options) {
                const child = spawn(exe, [peer, scenario], { ...options, stdio:['pipe','pipe','inherit'] });
                children.push(child);
                return child;
            },
        });
        t.after(() => driver.dispose());
        const {id} = await driver.open({ kok: {input:true,output:true,immersion:true} });
        assert.equal(driver.isAlive(id), true);
        const material = {request_id:'b'.repeat(32),input:'只读一次'};
        await assert.rejects(driver.send(id, 'test', {material}), {code,reason});
        assert.equal(driver.isAlive(id),false);
        assert.equal(children.length,1);
        assert.equal(children[0].exitCode,0);
    }
});

kokTest('原版 KOK 经 ACP 子进程和真实 MCP 中继读写两轮，支持空文本结束，丢弃额外收尾语', async t => {
    let launches = 0;
    const driver = new AcpDriver({
        executable: process.execPath, requestTimeoutMs: 10000, promptTimeoutMs: 10000,
        spawn(exe, _args, options) {
            launches++;
            return spawn(exe, [peer], { ...options, stdio: ['pipe', 'pipe', 'inherit'] });
        },
    });
    const conversation = new Conversation(driver);
    t.after(async () => { await conversation.reset(); await driver.dispose(); });

    // Only replace the local HTTP hop. Both KOK wrappers and AGY transports run unchanged.
    const origin = 'http://127.0.0.1:8000';
    const scope = randomUUID();
    const reports = [], turns = [];
    const { intercept } = connect({
        origin, headers: () => ({}), notify() {}, track() {},
        consume: () => ({ scope, turn: randomUUID(), kokMode: 'native' }),
        async next(path, { body, signal }) {
            assert.equal(path, endpoint + 'turn');
            const frames = [];
            await conversation.run(JSON.parse(body), signal, frame => frames.push(frame));
            turns.push(frames);
            return new Response(frames.map(frame => JSON.stringify(frame) + '\n').join(''),
                { headers: { 'Content-Type': 'application/x-ndjson' } });
        },
    });
    const settings = { input: true, output: true, strictOutput: true, immersion: true };
    const messages = [{ role: 'system', content: '雨后的邮局。' }];
    const getChat = () => messages.slice(1).map(({role,content}) => ({is_user:role==='user',mes:content}));
    const fetch = wrapFetch(intercept, origin, () => settings, report => reports.push(report), getChat, () => () => {});
    for (const round of [1, 2]) {
        const stream = round === 2;
        const input = '来信 ' + randomUUID() + '\n“新的一天。” 🌂';
        messages.push({ role: 'user', content: input });
        const response = await fetch('/api/backends/chat-completions/generate', {
            method: 'POST', body: JSON.stringify({
                chat_completion_source: 'custom', custom_url: address, model: 'agy-default', type: 'normal', messages, stream,
            }),
        });
        const raw = await response.text();
        assert.equal(response.status, 200, raw);
        const [start, done] = turns.at(-1);
        assert.deepEqual(turns.at(-1).map(frame => frame.event), ['start', 'done']);
        assert.equal(start.native, true);
        assert.equal(start.reuse, round === 2);
        assert.equal(done.read, true);
        assert.equal(done.submitted, true);
        assert.equal(done.answer.tool_calls[0].function.name, 'kok_emit_answer');
        assert.doesNotMatch(raw, /模拟 CLI 收尾语|tool_calls|kok_emit_answer/);
        const choices = stream
            ? raw.trimEnd().split('\n\n').filter(line => line !== 'data: [DONE]').map(line => JSON.parse(line.slice(6)).choices[0])
            : JSON.parse(raw).choices;
        assert.equal(choices.at(-1).finish_reason, 'stop');
        const content = stream ? choices.map(c => c.delta.content ?? '').join('') : choices[0].message.content;
        assert.equal(content, '第' + round + '封回信。\n' + input);
        assert.match(reports.at(-1), /已提取工具结果/);
        messages.push({ role: 'assistant', content });
    }
    assert.equal(launches, 1);
    assert.equal(turns.length, 2);
});
