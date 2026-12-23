import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardProgram, KokBridge } from '../plugins/agy-local/mcp.mjs';

const full = {input:true,output:true,immersion:true};
const read = 'kok_read_input', emit = 'kok_emit_answer';
const id = {request_id:'f'.repeat(32)};
const material = {...id, input:'本轮短句'};
const receipt = {status:'completed', content:'交付的正文'};

test('真实钩子程序只批准当前服务精确匹配的已启用工具，错误格式默认拒绝', () => {
    function decision(plan, value) {
        const proc = spawnSync(process.execPath, ['--input-type=module','-e',guardProgram(plan)], {
            input:typeof value === 'string' ? value : JSON.stringify({toolCall:value}),
            encoding:'utf8', windowsHide:true, timeout:5000,
        });
        assert.equal(proc.status,0);
        return JSON.parse(proc.stdout).decision;
    }
    const call = (name,server='koklocal') => ({ name:'call_mcp_tool',args:{ServerName:server,ToolName:name,Arguments:{}} });
    for (const name of [read,emit]) {
        assert.equal(decision(full,call(name)), 'auto_approve');
        assert.equal(decision(undefined,call(name)), 'deny');
    }
    for (const input of [call('read_file'), call(emit,'other'), call([read]), call(read+' '),
        {name:'mcp_koklocal_kok_read_input'}, {name:'run_command'}, {name:'read_file'}, {}, '{invalid']) {
        assert.equal(decision(full,input),'deny');
    }
    assert.equal(decision({input:true},call(emit)),'deny');
    assert.equal(decision({output:true},call(read)),'deny');
});

async function setup(t, plan=full, onFatal) {
    const dir = mkdtempSync(join(tmpdir(),'kok-test-'));
    const channel = new KokBridge(plan, onFatal);
    t.after(() => { channel.close(); rmSync(dir,{recursive:true,force:true}); });
    const config = await channel.open(dir);
    const {KOK_PIPE:pipe,KOK_NONCE:key} = Object.fromEntries(config.env.map(v => [v.name,v.value]));
    assert.equal(config.name,'koklocal');
    assert.equal(config.command,process.execPath);
    assert.equal(config.args.length,1);
    assert.match(config.args[0],/[/\\]relay\.mjs$/);
    assert.ok(!JSON.stringify(config).includes(material.input));
    const socket = createConnection({path:pipe});
    await once(socket,'connect');
    socket.write(key+'\n');
    const lines = createInterface({input:socket})[Symbol.asyncIterator]();
    let n = 0;
    async function rpc(method,params) {
        socket.write(JSON.stringify({jsonrpc:'2.0',method,id:++n,params})+'\n');
        const reply = JSON.parse((await lines.next()).value);
        assert.equal(reply.id,n);
        return reply;
    }
    const call = async (name,args) => (await rpc('tools/call',{name,arguments:args})).result;
    const init = await rpc('initialize',{protocolVersion:'2025-06-18'});
    assert.deepEqual(init.result.capabilities,{tools:{}});
    assert.equal(init.result.serverInfo.version,'1.6.2');
    assert.equal(channel.isAlive,false);
    const {tools} = (await rpc('tools/list')).result;
    await channel.ready();
    assert.equal(channel.isAlive,true);
    return {channel,pipe,key,call,tools,rpc,socket};
}

test('中继断开使会话失效，额外的未认证连接不应掩盖故障', {timeout:5000}, async t => {
    const dropped = Promise.withResolvers();
    const {channel,pipe,socket} = await setup(t, full, dropped.resolve);
    const other = createConnection({path:pipe});
    await once(other,'connect');
    t.after(() => other.destroy());
    socket.end();
    const error = await dropped.promise;
    assert.equal(error.code,'ACP_KOK_SETUP');
    assert.equal(error.reason,'disconnected');
    assert.equal(channel.isAlive,false);
    assert.throws(()=>channel.begin(material),{code:'ACP_KOK_SETUP'});
});

test('首次无效调用即通知驱动，固定原因不带用户输入或参数', async t => {
    const errors = [];
    const {channel,call} = await setup(t, full, error=>errors.push(error));
    for (const [reason,actions] of [
        ['order', [[emit,receipt]]],
        ['wrong_id', [[read,{request_id:'SECRET'}]]],
        ['schema', [[read,id],[emit,{content:'SECRET'}]]],
        ['duplicate', [[read,id],[emit,receipt],[emit,receipt]]],
        ['tool', [['read_file',{}]]],
    ]) {
        channel.begin(material);
        for (const [name,args] of actions) await call(name,args);
        assert.equal(errors.length,1);
        const error = errors.pop();
        assert.equal(error.code,'ACP_KOK_INVALID');
        assert.equal(error.reason,reason);
        assert.doesNotMatch(JSON.stringify(error), /SECRET|本轮短句|交付的正文/);
        assert.throws(()=>channel.finish(),{code:'ACP_KOK_INVALID',reason});
    }
});

test('未认证管道不返回数据，不提供资源、文件或其他工具', async t => {
    const {pipe,key,rpc,tools,call} = await setup(t);
    const untrusted = createConnection({path:pipe});
    const bytes = [];
    untrusted.on('data',chunk => bytes.push(chunk));
    const closed = once(untrusted,'close');
    untrusted.write(key.split('').reverse().join('')+'!\n');
    await closed;
    assert.equal(bytes.length,0);
    assert.equal((await rpc('resources/read',{})).error.code,-32601);
    assert.deepEqual(tools.map(t=>t.name),[read,emit]);
    assert.deepEqual(tools[1].inputSchema.required,['status','content']);
    assert.equal((await call(read,id)).isError,true);
});

test('同一会话内只读取当轮，成功提交后不混入收尾语，旧编号失效', async t => {
    const {channel,call} = await setup(t);
    channel.begin(material);
    assert.equal(channel.acceptsText,false);
    assert.deepEqual(JSON.parse((await call(read,id)).content[0].text),material);
    assert.equal(channel.acceptsText,true);
    assert.equal((await call(emit,receipt)).isError,false);
    assert.equal(channel.acceptsText,false);
    assert.deepEqual(channel.finish(),{read:true,receipt});
    assert.equal((await call(emit,receipt)).isError,true);
    channel.begin({request_id:'a'.repeat(32),input:'新一轮'});
    const denied = await call(read,id);
    assert.equal(denied.isError,true);
    assert.doesNotMatch(JSON.stringify(denied),/新一轮|本轮短句/);
    assert.throws(()=>channel.finish(),{code:'ACP_KOK_INVALID'});
});

test('乱序、错编号、越权、重复提交、额外字段或状态错误使本轮作废', async t => {
    const {channel,call} = await setup(t);
    for (const actions of [
        [[emit,receipt]], [[read,{...id,path:'unexpected'}]], [['read_file',{}]], [[read,id],[read,id]],
        [[read,id],[emit,{content:'无状态'}]], [[read,id],[emit,{...receipt, extra:1}]],
        [[read,id],[emit,receipt],[emit,receipt]], [[read,id],[emit,{...receipt,status:'invalid'}]],
    ]) {
        channel.begin(material);
        let last;
        for (const [name,args] of actions) last=await call(name,args);
        assert.equal(last.isError,true);
        assert.throws(()=>channel.finish(),{code:'ACP_KOK_INVALID'});
    }
    channel.begin(material);
    assert.throws(()=>channel.finish(),{code:'ACP_KOK_READ'});
});

test('原生输入、输出可独立使用，取消后拒绝迟到提交，纯文本不建工具', async t => {
    assert.throws(()=>new KokBridge({}),{code:'ACP_KOK_SETUP'});
    const a=await setup(t,{input:true}), b=await setup(t,{output:true});
    assert.deepEqual(a.tools.map(t=>t.name),[read]);
    assert.deepEqual(b.tools.map(t=>t.name),[emit]);
    assert.deepEqual(b.tools[0].inputSchema.required,['content']);
    assert.notEqual(a.key,b.key);
    assert.notEqual(a.pipe,b.pipe);
    a.channel.begin(material);
    await a.call(read,id);
    assert.deepEqual(a.channel.finish(),{read:true,receipt:undefined});
    const ctrl=new AbortController();
    b.channel.begin(undefined,ctrl.signal);
    ctrl.abort();
    assert.equal((await b.call(emit,{content:'迟到'})).isError,true);
    assert.throws(()=>b.channel.finish(),{code:'ACP_CANCELLED'});
    b.channel.begin();
    assert.equal((await b.call(emit,{content:'及时'})).isError,false);
    assert.deepEqual(b.channel.finish(),{read:false,receipt:{content:'及时'}});
});
