import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { compact } from '../plugins/agy-local/capacity.mjs';
import { Conversation } from '../plugins/agy-local/conversation.mjs';
import { historyBounds } from '../public/scripts/extensions/third-party/agy-local/history.js';

const system = content => ({role:'system',content});
const user = content => ({role:'user',content});
const assistant = content => ({role:'assistant',content});

function layout(history) {
    const messages = [system('设定'),...history,system('预设尾注')];
    const rows = history.map((m,i) => ({...m,identifier:'chatHistory-'+(i+1)}));
    const root = {collection:[{...messages[0],identifier:'main'}, {collection:rows},
        {...messages.at(-1),identifier:'tail'}]};
    const chat = history.filter(m=>m.role !== 'system').map(m=>({is_user:m.role==='user',mes:m.content}));
    return {root, messages, chat, hint:historyBounds(root,messages,chat)};
}

function setup(t) {
    const sent = [], scope = randomUUID();
    const conversation = new Conversation({
        async open() { return {id:randomUUID()}; },
        async close() {},
        async send(id,prompt) {
            sent.push(prompt);
            return {text:'回信',stopReason:'end_turn'};
        },
    });
    t.after(()=>conversation.reset());
    async function run(history) {
        const {messages,hint} = layout(history);
        const events = [];
        const body = {scope,turn:randomUUID(),type:'normal',model:'offline',
            messages,historyHint:hint,settings:{overflow:'compact'}};
        await conversation.run(body,new AbortController().signal,event=>events.push(event));
        return events[0];
    }
    return {sent,run};
}

test('深度 0 系统注入留在本轮尾部，下一轮保留新注入并复用正文', async t=>{
    const {run,sent} = setup(t);
    const first = [assistant('开场'),user('第一问')];
    const original = [...first,system('旧注入'),system('第二条注入')];
    const {hint} = layout(original);
    assert.equal(hint.end,3);
    assert.equal(hint.count,6);
    await run(original);
    assert.match(sent[0],/第一问[\s\S]*旧注入[\s\S]*第二条注入[\s\S]*预设尾注/);
    const start = await run([...first,assistant('回信'),user('第二问'),system('新注入')]);
    assert.equal(start.reuse,true);
    assert.match(sent[1],/第二问[\s\S]*新注入[\s\S]*预设尾注/);
    assert.doesNotMatch(sent[1],/开场|第一问|旧注入|第二条注入|回信/);
});

test('尾部助手发言、不匹配的玩家输入和全系统段都不能猜测边界', ()=>{
    assert.equal(layout([system('只有系统')]).hint,undefined);
    assert.equal(layout([user('玩家'),assistant('助手'),system('注入')]).hint,undefined);
    const {root,messages} = layout([user('玩家'),user('额外指令'),system('注入')]);
    assert.equal(historyBounds(root,messages,[{is_user:true,mes:'玩家'}]),undefined);
});

test('系统注入隔开两段问答时只精简最早一段，保留开场、近况和当前输入', async t=>{
    const {run,sent} = setup(t);
    const history = [assistant('开场'),user('最早'+'旧'.repeat(60000)),assistant('旧答'),
        system('世界书'),user('较近'+'新'.repeat(3000)),assistant('近答'),
        user('最新'),assistant('新答'),user('现在'),system('深度零')];
    const start = await run(history);
    assert.equal(start.metrics.dropped,2);
    assert.doesNotMatch(sent[0],/最早|旧答/);
    assert.match(sent[0],/设定[\s\S]*开场[\s\S]*世界书[\s\S]*较近[\s\S]*近答[\s\S]*最新[\s\S]*新答[\s\S]*现在[\s\S]*深度零[\s\S]*预设尾注/);
});

test('最旧一段不足以腾出空间或系统注入拆开首对时，停止且不发送', async t=>{
    const {run,sent} = setup(t);
    const recent = [user('新'.repeat(63000)),assistant('近答'),user('现在')];
    for (const old of [
        [user('最早'),assistant('旧答'),system('注入')],
        [user('最早'),system('注入'),assistant('旧答')],
    ]) {
        await assert.rejects(run([...old,...recent]),/188000/);
    }
    assert.equal(sent.length,0);
});

test('旧对话无法与保存的聊天对齐或偏移指向中间时，拒绝精简', ()=>{
    const {root,messages,chat,hint} = layout([user('最早'),assistant('旧答'),system('注入'),
        user('较近'),assistant('近答'),user('现在')]);
    chat[0].mes='内容已改写';
    const unmatched = historyBounds(root,messages,chat);
    assert.equal(unmatched.end,hint.end);
    assert.equal(unmatched.compactFrom,null);
    for (const h of [unmatched,{...hint,compactFrom:4}]) {
        assert.equal(compact(h,messages,()=>assert.fail('不得裁掉中间问答'),0),undefined);
    }
});
