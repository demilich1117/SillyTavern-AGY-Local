import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Conversation } from '../plugins/agy-local/conversation.mjs';
import { kokTest, prepare, skipKok } from './fixtures/integrations.mjs';
import { historyBounds } from '../public/scripts/extensions/third-party/agy-local/history.js';

const sys=content=>({role:'system',content}), user=content=>({role:'user',content}), ai=content=>({role:'assistant',content});
const prefix=[sys('设定'),ai('你好')];
const tail=[sys('尾注'),ai('预填'),sys('最终要求')];
function setup(t, processMessages) {
    const scope=randomUUID(), sent=[], opened=[], closed=[];
    const driver={
        reply:'回信', isAlive(id){return !closed.includes(id);},
        async open(){const id=randomUUID(); opened.push(id); return {id,models:[{id:'a'}],currentModel:'a'};},
        async close(id){closed.push(id);},
        async send(id,prompt,{onText,material}){
            sent.push(prompt);
            const text=this.answer?.(prompt) ?? this.reply;
            onText(text);
            return {text,stopReason:'end_turn',read:!!material,usage:{inputTokens:7,cachedReadTokens:3,totalTokens:10}};
        },
    };
    const conversation=new Conversation(driver,undefined,processMessages);
    t.after(()=>conversation.reset());
    async function run(history,extra={},suffix=tail,mode=null,signal=new AbortController().signal) {
        const messages=[...prefix,...history,...suffix];
        const body={turn:randomUUID(),scope,model:'a',type:'normal',messages,chat_completion_source:'custom',
            historyHint:{start:1,end:2+history.length,count:messages.length,compactFrom:2},
            settings:{trimSpaces:true}, ...extra};
        const parts=[];
        await conversation.run(mode?prepare(body,mode).request:body,signal,p=>parts.push(p));
        return parts;
    }
    return {run,sent,opened,closed,driver,conversation};
}
test('酒馆历史标识在系统合并和分组两种结构下均需与真实消息对齐',()=>{
    const messages=[...prefix,user('你好呀'),...tail];
    const rows=messages.map((m,i)=>({...m,identifier:['main','chatHistory-1','chatHistory-2','a','b','c'][i]}));
    const chat=[{is_user:false,mes:'你好'},{is_user:true,mes:'你好呀'}];
    for(const collection of [rows,[rows[0],{collection:rows.slice(1,3)},...rows.slice(3)]]){
        const hint=historyBounds({collection},messages,chat);
        assert.equal(hint.end,3);
        assert.equal(hint.start,1);
        assert.equal(hint.count,6);
        assert.equal(hint.compactFrom,2);
        assert.equal(historyBounds({collection},[...messages,sys('变化')],chat),undefined);
        assert.equal(historyBounds({collection},messages,[{is_user:true,mes:'别的输入'}]),undefined);
    }
});
test('核对纯历史，严格合并后保留原位尾注、预填及变动的本轮指令',async t=>{
    const {run,sent}=setup(t,messages=>{
        const out=[];
        for (const m of messages) {
            if (out.length && m.role==='system') m.role='user';
            if(out.at(-1)?.role===m.role) out.at(-1).content+='\n\n'+m.content;
            else out.push(m);
        }
        return out;
    });
    await run([user('一')]);
    const [start]=await run([user('一'),ai('回信'),user('二')],{},[sys('最新尾注'),ai('预填'),sys('最终要求')]);
    assert.equal(start.reuse,true);
    assert.doesNotMatch(sent[1],/你好|回信/);
    assert.match(sent[1],/二[\s\S]*最新尾注[\s\S]*预填[\s\S]*最终要求/);
    assert.ok(start.metrics.fullBytes>start.metrics.sentBytes);
    assert.equal(start.metrics.round,2);
    assert.equal((await run([user('一'),ai('改稿'),user('二'),ai('回信'),user('三')]))[0].reuse,false);
});
test('缺失或有误的边界不剥离尾注；历史中的系统变化必须重建',async t=>{
    const {run}=setup(t);
    for(const historyHint of [undefined,{start:1,end:3,count:999},{start:1,end:4,count:6}]) {
        await run([user('一')],{historyHint});
        assert.equal((await run([user('一'),ai('回信'),user('二')],{historyHint}))[0].reuse,false);
    }
    await run([sys('旧世界书'),user('一')]);
    assert.equal((await run([sys('新世界书'),user('一'),ai('回信'),user('二')]))[0].reuse,false);
});
test('仅在宿主启用清理时接受回复边缘空白，改稿不等价',async t=>{
    for (const trimSpaces of [true,false]) {
        const {run,driver}=setup(t);
        driver.reply='回信\n';
        const extra={settings:{trimSpaces}};
        await run([user('一')],extra);
        assert.equal((await run([user('一'),ai('回信'),user('二')],extra))[0].reuse,trimSpaces);
    }
});
kokTest('文字兼容仅输出的临时提醒不写入历史摘要',async t=>{
    const {run,driver}=setup(t);
    driver.reply='[[KOK_EMIT_1]]\n{"content":"回信"}';
    await run([user('一')],{},[],{output:true});
    assert.equal((await run([user('一'),ai('回信'),user('二')],{},[],{output:true}))[0].reuse,true);
});
test('模型查询与增量请求均剔除死亡进程，轮次上限按账号设置',async t=>{
    const {run,conversation,opened,closed}=setup(t);
    const signal=new AbortController().signal;
    await conversation.models(signal);
    closed.push(opened[0]);
    await conversation.models(signal);
    assert.equal(opened.length,2);
    await run([user('一')]);
    closed.push(opened.at(-1));
    const next=[user('一'),ai('回信'),user('二')];
    assert.equal((await run(next))[0].reuse,false);
    const [start]=await run([...next,ai('回信'),user('三')],{settings:{maxRounds:1,idleMinutes:30,trimSpaces:true}});
    assert.equal(start.reuse,false);
    assert.equal(start.metrics.maxRounds,1);
    assert.equal(start.metrics.idleMinutes,30);
});
test('全量超限时仍可增量，容量指标可预警，默认拒绝自动分片',async t=>{
    const {run,driver,sent}=setup(t);
    const history=[user('字'.repeat(62000))];
    driver.reply='回'.repeat(900);
    await run(history);
    const next=[...history,ai(driver.reply),user('继续')];
    const [start]=await run(next);
    assert.equal(start.reuse,true);
    assert.ok(start.metrics.fullBytes>188000);
    await assert.rejects(run(next,{type:'regenerate'}),e=>e.metrics.fullBytes>188000 && /188000/.test(e.message));
    assert.equal(sent.length,2);
});
test('显式压缩只移除已确认的最旧成对历史，保留当前输入、设定、系统和预填',async t=>{
    const {run,sent}=setup(t);
    const settings={overflow:'compact'};
    const history=[user('旧'.repeat(63000)),ai('老回复'),user('最近'),ai('新回复'),user('现在')];
    const [start]=await run(history,{settings});
    assert.equal(start.metrics.dropped,2);
    assert.doesNotMatch(sent[0],/旧|老回复/);
    assert.match(sent[0],/设定[\s\S]*你好[\s\S]*最近[\s\S]*现在[\s\S]*最终要求/);
    await assert.rejects(run(history,{settings,historyHint:undefined}),/188000/);
    await assert.rejects(run([user('旧'.repeat(63000)),sys('必须保留'),user('现在')],{settings}),/188000/);
    assert.equal(sent.length,1);
});
test('显式分片限定纯文字、校验每片、完整 UTF-8、仅显示最终正文并汇总用量',async t=>{
    const {run,sent,driver}=setup(t);
    const settings={overflow:'split'};
    const history=[user('🍀'.repeat(49000)),ai('回忆'),user('现在')];
    driver.answer=p=>p.includes('[[AGY_NEXT_1]]')?'[[AGY_NEXT_1]]':'最后回复';
    const events=await run(history,{settings,stream:true});
    assert.equal(sent.length,2);
    assert.ok(sent.every(p=>Buffer.byteLength(p)<=188000 && !p.includes('�')));
    assert.equal(sent.join('').match(/🍀/gu).length,49000);
    assert.ok(events[0].buffered);
    assert.equal(events.filter(p=>p.event==='text').length,0);
    assert.equal(events.at(-1).answer.content,'最后回复');
    assert.equal(events.at(-1).usage.totalTokens,20);
    assert.equal(events.at(-1).metrics.parts,2);
    if (skipKok) t.diagnostic('跳过 KOK 工具请求禁止分片的断言，'+skipKok);
    else await assert.rejects(run(history,{settings},tail,{output:true}),/分片/);
    driver.answer=()=> '错误回执';
    await assert.rejects(run(history,{settings}),/分片/);
    assert.equal(sent.length,3);
    driver.answer=p=>p.includes('[[AGY_NEXT_1]]')?'[[AGY_NEXT_1]]':'[[AGY_NEXT_2]]';
    await assert.rejects(run(history,{settings,stream:true}),/回执/);
    assert.equal(sent.length,5);
});

test('分片只收到部分用量时标明缺失，不以单片 Token 冒充总量',async t=>{
    const {run,driver}=setup(t);
    const original=driver.send.bind(driver);
    driver.answer=p=>p.includes('[[AGY_NEXT_1]]')?'[[AGY_NEXT_1]]':'最后回复';
    driver.send=async (...args)=>{
        const result=await original(...args);
        if(result.text==='[[AGY_NEXT_1]]') delete result.usage;
        return result;
    };
    const frames=await run([user('长'.repeat(63000))],{settings:{overflow:'split'}});
    const done=frames.at(-1);
    assert.equal(done.event,'done');
    assert.equal(done.metrics.calls,2);
    assert.equal(done.metrics.partialUsage,true);
    assert.equal(done.usage,undefined);
});

function splitReports(t,first,second) {
    const {run,driver}=setup(t);
    let calls=0;
    driver.send=async ()=>{
        const usage=++calls===1 ? first : second;
        if (usage instanceof Error) throw usage;
        return {text:calls===1?'[[AGY_NEXT_1]]':'最后回复',stopReason:'end_turn',usage};
    };
    return run([user('长'.repeat(63000))],{settings:{overflow:'split'}});
}

test('分片按字段核对输入和缓存，保留完整总量、零值及其他用量',async t=>{
    const first={inputTokens:5,cachedWriteTokens:0,totalTokens:10,outputTokens:3};
    const second={cachedReadTokens:7,cachedWriteTokens:2,totalTokens:12};
    const done=(await splitReports(t,first,second)).at(-1);
    assert.deepEqual(done.usage,{cachedWriteTokens:2,totalTokens:22,outputTokens:3});
    assert.ok(!done.metrics.partialUsage);
    const complete=(await splitReports(t,{...first,cachedReadTokens:0},
        {inputTokens:2,cachedReadTokens:0,totalTokens:12})).at(-1);
    assert.deepEqual(complete.usage,{inputTokens:7,cachedReadTokens:0,totalTokens:22,outputTokens:3});
});

test('分片中途失败时核对已调用分片的缓存，末片异常仍可报告完整总量',async t=>{
    const first={inputTokens:5,cachedReadTokens:4,cachedWriteTokens:3,totalTokens:10};
    await assert.rejects(splitReports(t,Object.assign(new Error('首片失败'),{usage:first})),error=>{
        assert.equal(error.metrics.calls,1);
        assert.equal(error.metrics.partialUsage,true);
        assert.deepEqual(error.usage,{inputTokens:5,cachedReadTokens:4,cachedWriteTokens:3});
        return true;
    });
    const failure=Object.assign(new Error('末片失败'),{usage:{inputTokens:0,cachedWriteTokens:1,totalTokens:12}});
    await assert.rejects(splitReports(t,first,failure),error=>{
        assert.equal(error,failure);
        assert.deepEqual(error.usage,{inputTokens:5,cachedWriteTokens:4,totalTokens:22});
        assert.ok(!error.metrics.partialUsage);
        return true;
    });
    await assert.rejects(splitReports(t,first,new Error('断开')),error=>{
        assert.equal(error.usage,undefined);
        assert.equal(error.metrics.partialUsage,true);
        return true;
    });
});
