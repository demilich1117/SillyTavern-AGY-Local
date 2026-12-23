import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AuxiliaryQueue } from '../plugins/agy-local/auxiliary.mjs';
import { Conversation } from '../plugins/agy-local/conversation.mjs';
import { AcpDriver } from '../plugins/agy-local/driver.mjs';
import { mount } from '../plugins/agy-local/index.mjs';

const user = content => ({role:'user',content});
const body = (extra={}) => ({turn:randomUUID(),task:'table',model:'aux-model',messages:[user('第一题')],...extra});
const result = {text:'  完整结果\n',stopReason:'end_turn',usage:{inputTokens:6,totalTokens:10,private:'敏感值'}};
function fixture(t, busy, send) {
    const opens = [], sends = [], closes = [], live = new Set();
    const driver = {
        async open(options) {
            const id = randomUUID();
            opens.push({id,...options});
            live.add(id);
            return {id,currentModel:options.model,models:[]};
        },
        isAlive(id) { return live.has(id); },
        async send(id,prompt,options) {
            assert.ok(live.has(id));
            sends.push({id,prompt,options});
            if (send) return send(id,prompt,options);
            options.onText?.(result.text);
            return result;
        },
        async close(id) { closes.push(id); live.delete(id); },
    };
    const queue = new AuxiliaryQueue(driver,busy);
    t.after(()=>queue.dispose());
    function submit(data=body()) {
        const ctrl = new AbortController(), frames = [];
        const done = queue.run(data,ctrl.signal,frame=>frames.push(frame));
        return {done,frames,ctrl,data};
    }
    return {driver,opens,sends,closes,queue,submit};
}

test('四类辅助请求按指定模型使用独立临时会话，保留消息顺序及回复格式，仅返回筛选后的用量', async t => {
    const {submit,opens,sends,closes} = fixture(t);
    const messages = [{role:'system',content:'格式要求'}, {role:'assistant',name:'甲',content:'前一段'}, user('本次输入')];
    for (const task of ['table','theater','summary','other']) {
        const model = 'model-' + task;
        const {done,frames} = submit(body({task,model,messages}));
        await done;
        assert.deepEqual(frames.map(f=>f.event),['queued','start','done']);
        assert.equal(frames[0].position,1);
        assert.equal(frames[1].model,model);
        assert.equal(opens.at(-1).model,model);
        assert.equal(opens.at(-1).kok,undefined);
        const {prompt,options} = sends.at(-1);
        assert.match(prompt,/格式要求[\s\S]+甲[\s\S]+前一段[\s\S]+本次输入/);
        assert.equal(options.material,undefined);
        const output = frames.at(-1);
        assert.deepEqual(output.answer,{content:result.text});
        assert.deepEqual(output.usage,{inputTokens:6,totalTokens:10});
        assert.equal(output.metrics.calls,1);
        assert.equal(output.metrics.sentBytes,Buffer.byteLength(prompt));
        assert.ok(output.metrics.totalMs >= output.metrics.firstMs);
        assert.doesNotMatch(JSON.stringify(frames),/格式要求|敏感值|本次输入/);
    }
    assert.equal(new Set(sends.map(s=>s.id)).size,4);
    assert.deepEqual(closes,opens.map(o=>o.id));
});

test('辅助入口严格限制字段、角色、任务、模型和含包装的 UTF-8 大小，拒绝时不启动 CLI', async t => {
    const {submit,opens,sends} = fixture(t);
    for (const invalid of [
        {turn:'bad'}, {task:'chat'}, {task:'__proto__'}, {model:''}, {model:'agy-default'}, {model:'x\n'},
        {settings:{}}, {url:'https://example.invalid'}, {tools:[]}, {stream:true}, {kokMode:'native'}, {messages:[]},
        {messages:[user('   ')]}, {messages:[user([{type:'text',text:'不收文本块'}])]},
        {messages:[{...user('x'),name:'甲\n'}]}, {messages:[{...user('x'),tool_calls:[]}]},
        {messages:[{...user('x'),role:'tool'}]}, {messages:[null]}, {messages:[user('汉'.repeat(62666))]},
    ]) {
        const {done,frames} = submit(body(invalid));
        await assert.rejects(done,{status:422});
        assert.equal(frames.length,0);
    }
    assert.equal(opens.length,0);
    assert.equal(sends.length,0);
});

test('主聊天忙时最多五个辅助任务等待，撤销实时更新顺位，重复请求不会入队', {timeout:3000}, async t => {
    let busy = true;
    const {submit,opens,sends} = fixture(t,()=>busy);
    const jobs = Array.from({length:5},(_,i)=>submit(body({messages:[user('任务'+i)]})));
    await assert.rejects(submit(jobs[0].data).done,{status:409});
    await assert.rejects(submit().done,{status:429});
    assert.equal(opens.length,0);
    jobs[0].ctrl.abort();
    await assert.rejects(jobs[0].done,{code:'ACP_CANCELLED'});
    assert.deepEqual(jobs[1].frames.map(f=>f.position),[2,1]);
    await assert.rejects(submit(jobs[0].data).done,{status:409});
    busy = false;
    await Promise.all(jobs.slice(1).map(j=>j.done));
    assert.deepEqual(sends.map(s=>s.prompt.slice(-3)),['任务1','任务2','任务3','任务4']);
    await assert.rejects(submit({...jobs[1].data,turn:jobs[1].data.turn.toUpperCase()}).done,{status:409});
    assert.equal(opens.length,4);
});

test('辅助运行期间主聊天可即时发送并增量，下一辅助等待主聊天结束，两者互不关闭会话', {timeout:4000}, async t => {
    const auxReady = Promise.withResolvers(), auxDone = Promise.withResolvers();
    const mainReady = Promise.withResolvers(), mainDone = Promise.withResolvers();
    const {driver,submit,opens,sends,closes} = fixture(t,()=>main.busy,async (_,prompt)=>{
        if (prompt.includes('阻塞辅助')) { auxReady.resolve(); await auxDone.promise; }
        if (prompt.includes('阻塞主聊')) { mainReady.resolve(); await mainDone.promise; }
        return {text:'已完成',stopReason:'end_turn'};
    });
    const main = new Conversation(driver);
    t.after(()=>main.reset());
    const scope = randomUUID(), messages = [user('主聊天第一轮')];
    const say = () => main.run({scope,turn:randomUUID(),model:'主模型',type:'normal',messages},
        new AbortController().signal,()=>{});
    await say();
    const first = submit(body({messages:[user('阻塞辅助')]}));
    await auxReady.promise;
    const second = submit();
    messages.push({role:'assistant',content:'已完成'},user('阻塞主聊'));
    const ongoing = say();
    await mainReady.promise;
    assert.equal(opens.length,2);
    assert.equal(sends[0].id,sends[2].id);
    assert.doesNotMatch(sends[1].prompt,/主聊天第一轮/);
    assert.doesNotMatch(sends[2].prompt,/阻塞辅助|主聊天第一轮/);
    auxDone.resolve();
    await first.done;
    assert.deepEqual(closes,[sends[1].id]);
    assert.equal(opens.length,2);
    mainDone.resolve();
    await ongoing;
    await second.done;
    assert.equal(opens.length,3);
    assert.deepEqual(closes,[sends[1].id,sends[3].id]);
    assert.equal(main.session.id,sends[0].id);
});

test('中途取消、迟到回复、异常结束和模型不符都不交付或重试，释放独立会话', async t => {
    const ready = Promise.withResolvers();
    const {driver,submit,opens,sends,closes} = fixture(t,undefined,async (_,prompt,{signal})=>{
        if (prompt.includes('等待取消')) {
            ready.resolve();
            await once(signal,'abort');
            return result;
        }
        return {...result,stopReason:'max_tokens'};
    });
    const job = submit(body({messages:[user('等待取消')]}));
    await ready.promise;
    job.ctrl.abort();
    await assert.rejects(job.done,{code:'ACP_CANCELLED'});
    assert.ok(!job.frames.some(f=>f.event==='done'));
    await assert.rejects(submit(job.data).done,{status:409});
    const failed = submit();
    await assert.rejects(failed.done,{status:502});
    assert.ok(!failed.frames.some(f=>f.event==='done'));
    const original = driver.open;
    driver.open = options => original({...options,model:'wrong'});
    await assert.rejects(submit().done,{status:502});
    assert.equal(sends.length,2);
    assert.deepEqual(closes,opens.map(o=>o.id));
});

test('插件退出取消当前辅助请求和整个等待队列', {timeout:3000}, async t => {
    const ready = Promise.withResolvers();
    const {submit,queue,opens,closes} = fixture(t,undefined,async (_,__,{signal})=>{
        ready.resolve();
        await once(signal,'abort');
        signal.throwIfAborted();
    });
    const first = submit();
    await ready.promise;
    const second = submit();
    const stopped = Promise.all([first,second].map(job=>assert.rejects(job.done,{code:'ACP_CANCELLED'})));
    await queue.dispose();
    await stopped;
    assert.equal(opens.length,1);
    assert.equal(closes.length,1);
    await assert.rejects(submit().done,{name:'AbortError'});
});

function http(t, driver) {
    const handlers = new Map();
    const queue = mount({post:(path,fn)=>handlers.set(path,fn)},new Conversation(driver));
    t.after(()=>queue.dispose());
    const route = handlers.get('/aux');
    assert.ok(route);
    return (extraHeaders={}) => {
        const req = {body:body(),socket:{remoteAddress:'127.0.0.1'},user:{profile:{handle:'default-user'}},
            headers:{host:'localhost:8000',origin:'http://localhost:8000','x-agy-local':'1',
                'content-type':'application/json',...extraHeaders}};
        const res = Object.assign(new EventEmitter(),{
            headers:{},frames:[],
            setHeader(key,value){this.headers[key]=value;},status(code){this.code=code;return this;},
            json(value){this.data=value;},write(line){this.headersSent=true;this.frames.push(JSON.parse(line));},
            end(){this.writableEnded=true;},
        });
        return {res,done:route(req,res)};
    };
}

test('辅助路由同样限制本机同源，NDJSON 错误只含固定信息和安全用量', async t => {
    const {driver,opens} = fixture(t,undefined,async ()=>{
        throw Object.assign(new Error('敏感原文'),{metrics:{detail:'敏感原文'},usage:result.usage});
    });
    const request = http(t,driver);
    const denied = request({origin:'https://example.invalid'});
    await denied.done;
    assert.equal(denied.res.code,403);
    assert.equal(opens.length,0);
    const {res,done} = request();
    await done;
    assert.match(res.headers['Content-Type'],/application\/x-ndjson/);
    assert.deepEqual(res.frames.map(f=>f.event),['queued','start','error']);
    assert.deepEqual(res.frames.at(-1).usage,{inputTokens:6,totalTokens:10});
    assert.doesNotMatch(JSON.stringify(res.frames),/敏感|第一题/);
    assert.equal(res.writableEnded,true);
});

test('辅助路由 HTTP 断开时中止驱动并清理，断开后不再推送正文', {timeout:3000}, async t => {
    const ready = Promise.withResolvers();
    const {driver,closes} = fixture(t,undefined,async (_,__,{signal})=>{
        ready.resolve(signal);
        await once(signal,'abort');
        return result;
    });
    const {res,done} = http(t,driver)();
    const signal = await ready.promise;
    res.destroyed = true;
    res.emit('close');
    await done;
    assert.ok(signal.aborted);
    assert.equal(closes.length,1);
    assert.deepEqual(res.frames.map(f=>f.event),['queued','start']);
});

test('真实驱动与离线 ACP 子进程按模型独立执行，辅助任务结束后主会话仍可用', {timeout:15000}, async t => {
    const peer = fileURLToPath(new URL('./fixtures/acp-stub.mjs',import.meta.url));
    const children = [];
    const driver = new AcpDriver({
        executable:process.execPath, requestTimeoutMs:4000, promptTimeoutMs:4000,
        spawn(exe,_args,options) {
            const child = spawn(exe,[peer],options);
            children.push(child);
            return child;
        },
    });
    const main = new Conversation(driver);
    const queue = new AuxiliaryQueue(driver,()=>main.busy);
    t.after(async () => { await queue.dispose(); await main.reset(); await driver.dispose(); });
    await main.models(new AbortController().signal);
    const mainId = main.session.id;
    for (const text of ['第一次请求','第二次请求']) {
        const frames = [];
        await queue.run(body({model:'b',messages:[user(text)]}),new AbortController().signal,f=>frames.push(f));
        assert.equal(frames[1].model,'b');
        const answer = frames.at(-1).answer.content;
        assert.ok(answer.startsWith('回复1-') && answer.endsWith(text));
        if (text === '第二次请求') assert.ok(!answer.includes('第一次请求'));
        assert.equal(children.at(-1).exitCode,0);
        assert.equal(main.session.id,mainId);
        assert.equal(main.session.currentModel,'a');
        assert.ok(driver.isAlive(mainId));
    }
    assert.equal(children.length,3);
    assert.equal((await driver.send(mainId,'主聊天')).text,'回复1-主聊天');
});
