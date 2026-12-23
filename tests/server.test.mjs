import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {localOnly, mount, parseQuota} from '../plugins/agy-local/index.mjs';
import {UserError} from '../plugins/agy-local/conversation.mjs';

function request(overrides={}) {
    return {
        headers:{host:'127.0.0.1:8000',origin:'http://127.0.0.1:8000','sec-fetch-site':'same-origin',
            'content-type':'application/json','x-agy-local':'1', ...overrides},
        socket:{remoteAddress:'::ffff:127.0.0.1'}, user:{profile:{handle:'default-user'}}, body:{},
    };
}
function response() {
    return Object.assign(new EventEmitter(), {
        setHeader(){}, status(code){this.code=code; return this;},
        json(data){this.value=data;}, write(line){this.headersSent=true;this.frames.push(JSON.parse(line));},
        end(){this.writableEnded=true;}, frames:[],
    });
}

test('仅本机同源默认用户，拒绝跨站、转发、无用户和非回环访问', () => {
    assert.ok(localOnly(request()));
    assert.ok(localOnly(request({host:'localhost:8000',origin:'http://localhost:8000'})));
    for(const overrides of [
        {origin:'null'}, {origin:undefined}, {origin:'http://127.0.0.1:9999'},
        {origin:'https://example.com',host:'example.com'}, {'x-forwarded-for':'127.0.0.1'},
        {'x-forwarded-host':'127.0.0.1'}, {'sec-fetch-site':'cross-site'},
        {'x-agy-local':undefined}, {'content-type':'text/plain'},
    ]) assert.equal(localOnly(request(overrides)),false);
    for (const extra of [{user:undefined},{user:{profile:{handle:'guest'}}},{socket:{remoteAddress:'192.168.1.1'}}])
        assert.equal(localOnly({...request(),...extra}),false);
});

test('未接入辅助驱动时只提供主操作和学习管理，未知错误不会把 CLI 原文带到浏览器', async () => {
    const endpoints = new Map();
    let calls = 0;
    const conversation = { async run(){calls++;throw new Error('sensitive');} };
    mount({post:(path,fn)=>endpoints.set(path,fn)},conversation);
    assert.deepEqual([...endpoints.keys()].sort(), ['/forget','/learning','/models','/quota','/reset','/turn']);
    for (const [req,status] of [[request({origin:'null'}),403],[{...request(),body:{input:'x'.repeat(2000001)}},413],[request(),502]]) {
        const res = response();
        await endpoints.get('/turn')(req,res);
        assert.equal(res.code,status);
        assert.ok(!JSON.stringify(res.value).includes('sensitive'));
    }
    assert.equal(calls,1);
    const res = response();
    conversation.run = async (_,signal,emit) => {emit({event:'start'}); throw new UserError('无效格式');};
    await endpoints.get('/turn')(request(),res);
    assert.deepEqual(res.frames,[{event:'start'},{event:'error',error:'无效格式'}]);
    assert.equal(res.writableEnded,true);
});

test('浏览器提前断开会终止当前 ACP 操作', async () => {
    let observed;
    const res=response();
    const endpoints = new Map();
    mount({post:(path,fn)=>endpoints.set(path,fn)}, {async run(_,signal) {
        observed=signal;
        res.destroyed=true;
        res.emit('close');
        signal.throwIfAborted();
    }});
    await endpoints.get('/turn')(request(),res);
    assert.equal(observed.aborted,true);
    assert.equal(res.value,undefined);
});

test('学习状态和清除均遵守本机账号检查，仅提供汇总值',async()=>{
    const endpoints=new Map();
    let clears=0;
    const conversation={
        learningStatus:()=>({count:1,available:true}),
        async forget(){clears++;return {ok:true,count:0,available:true};},
    };
    mount({post:(path,fn)=>endpoints.set(path,fn)},conversation);
    for(const path of ['/learning','/forget']){
        for (const req of [request({origin:'null'}),{...request(),user:{profile:{handle:'guest'}}}]) {
            const res=response();
            await endpoints.get(path)(req,res);
            assert.equal(res.code,403);
        }
        assert.equal(clears,0);
        const ok=response();
        await endpoints.get(path)(request(),ok);
        assert.deepEqual(ok.value,path==='/learning'?{count:1,available:true}:{ok:true,count:0,available:true});
    }
    assert.equal(clears,1);
});

test('配额只保留模型池、时间窗口、可用比例及刷新时间', () => {
    const rows=parseQuota('User: example@example.com\nGemini Models\tWeekly Limit Remaining\t82%\t1970-01-01T00:00:00Z\n' +
        'Other\tFive Hour Limit Remaining\t43%\t2027-01-01T00:00:00Z\n' +
        'Name\tWeekly\t900%\t0\nx@y.com\tWeekly\t88%\t0');
    assert.deepEqual(rows,[{pool:'Gemini Models',window:'每周',pct:'82%',reset:null},
        {pool:'Other',window:'5 小时',pct:'43%',reset:Date.UTC(2027,0,1)}]);
});
