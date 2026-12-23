import assert from 'node:assert/strict';
import test from 'node:test';
import { installPanel, observe, panelMarkup, sessionSettings } from '../public/scripts/extensions/third-party/agy-local/panel.js';

function setup(t,manage) {
    const fields={}, ctx={extensionSettings:{agy_local:{kokMode:'text'}}, saved:0, saveSettingsDebounced(){this.saved++;}};
    const element=()=>({
        children:[],
        addEventListener(key,fn){this[key]=fn;},
        setAttribute(key,value){this[key]=value;},
        replaceChildren(...nodes){this.children=nodes;},
        append(...nodes){this.children.push(...nodes);},
        focus(){this.focused=true;},
        select(){this.selected=true;},
    });
    const panel={querySelector(selector){
        const key=selector.slice(6,-1);
        assert.ok(key==='state' || panelMarkup.includes('data-'+key),selector);
        return fields[key]??=element();
    }};
    const clipboard={};
    for (const [key,value] of Object.entries({document:{createElement:element},navigator:{clipboard},window:{}})) {
        const old=Object.getOwnPropertyDescriptor(globalThis,key);
        Object.defineProperty(globalThis,key,{value,configurable:true});
        t.after(()=>old?Object.defineProperty(globalThis,key,old):delete globalThis[key]);
    }
    installPanel(panel,()=>ctx,()=>{},manage);
    fields.clear.click();
    return {fields,ctx,clipboard};
}

test('学习记录仅在动态设置首次展开时读取，成功帧覆盖较早的查询，清空统计不清空学习记录',async t=>{
    const calls=[], pending=Promise.withResolvers();
    const {fields}=setup(t,path=>{calls.push(path);return pending.promise;});
    const section=fields['session-settings'], status=fields['learning-status'];
    section.open=true;
    await section.toggle();
    assert.deepEqual(calls,[]);
    section.open=false;
    fields.reuseMode.value='dynamic';
    fields.reuseMode.change({isTrusted:true});
    assert.deepEqual(calls,[]);
    section.open=true;
    const first=section.toggle();
    assert.equal(fields.forget.disabled,true);
    await fields['learning-refresh'].click({isTrusted:true});
    assert.deepEqual(calls,['learning']);
    const frame=(count,extra={})=>observe({event:'done',metrics:{learning:{count,available:true}},...extra},{turn:'id'+count});
    frame(3);
    assert.match(status.textContent,/3 组/);
    pending.resolve({count:1,available:true});
    await first;
    assert.equal(fields.forget.disabled,false);
    frame(4,{blocked:true});
    frame(5,{event:'error'});
    fields.clear.click();
    assert.match(status.textContent,/3 组/);
    await section.toggle();
    assert.deepEqual(calls,['learning']);
});

test('确认后仅清空本机学习记录，保留聊天用量和设置，无权限和失败时可重试',async t=>{
    const calls=[], trusted={isTrusted:true};
    let result={count:4,available:false};
    const {fields,ctx}=setup(t,async path=>{
        calls.push(path);
        if (result instanceof Error) throw result;
        return result;
    });
    const status=fields['learning-status'], refresh=fields['learning-refresh'];
    await refresh.click({isTrusted:false});
    assert.deepEqual(calls,[]);
    await refresh.click(trusted);
    assert.match(status.textContent,/4 组.*本地存储不可用/);
    window.confirm=()=>false;
    await fields.forget.click(trusted);
    window.confirm=message=>{assert.match(message,/所有角色卡和预设.*无法撤销/);return true;};
    await fields.forget.click({isTrusted:false});
    assert.deepEqual(calls,['learning']);
    result=Object.assign(new Error('privateName'),{status:409});
    await fields.forget.click(trusted);
    assert.match(status.textContent,/等待本轮结束/);
    result={count:0,available:true};
    await fields.forget.click(trusted);
    assert.match(status.textContent,/清空失败/);
    assert.equal(fields.forget.disabled,false);
    submit(1000,1000);
    result={ok:true,count:0,available:true};
    await fields.forget.click(trusted);
    assert.equal(status.textContent,'学习记录 · 0 组');
    assert.deepEqual(calls,['learning','forget','forget','forget']);
    assert.equal(ctx.saved,0);
    assert.equal(fields['log-count'].textContent,'最近 1 轮');
    result={count:'invalid',available:true};
    await refresh.click(trusted);
    assert.match(status.textContent,/无法读取/);
    result={count:1,available:true};
    await refresh.click(trusted);
    assert.equal(status.textContent,'学习记录 · 1 组');
});

test('默认不附加复用选项，长线模式按账号保存且显示有效轮数，切回严格核对恢复原值',t=>{
    const {fields,ctx}=setup(t);
    function change(key,value,isTrusted=true){
        fields[key].value=value;
        fields[key].change({isTrusted});
    }
    assert.equal(fields.reuseMode.value,'strict');
    assert.equal(Object.hasOwn(sessionSettings(ctx),'reuseMode'),false);
    change('reuseMode','dynamic',false);
    change('reuseMode','unknown');
    assert.equal(ctx.saved,0);
    change('reuseMode','memory');
    assert.equal(sessionSettings(ctx).reuseMode,'memory');
    assert.match(fields['reuse-note'].textContent,/8 轮.*原文.*保留/);
    assert.match(fields['policy-badge'].textContent,/^8 轮/);
    assert.equal(sessionSettings(ctx).maxRounds,48);
    change('reuseMode','dynamic');
    assert.equal(ctx.extensionSettings.agy_local.reuseMode,'dynamic');
    assert.match(fields['reuse-note'].textContent,/条件触发的世界书和 EJS/);
    assert.match(fields['reuse-note'].textContent,/重发.*新内容.*编辑.*重建/);
    change('maxRounds','4');
    assert.match(fields['reuse-note'].textContent,/4 轮/);
    change('maxRounds','99');
    change('reuseMode','strict');
    assert.equal(Object.hasOwn(sessionSettings(ctx),'reuseMode'),false);
    assert.match(fields['policy-badge'].textContent,/^99 轮/);
    assert.equal(ctx.extensionSettings.agy_local.kokMode,'text');
    assert.equal(ctx.saved,5);
});

test('仅动态模式允许独立设置固定提示复用和自适应重建，切换模式保留账号偏好',t=>{
    const {fields,ctx}=setup(t);
    function change(key,value,isTrusted=true){
        const el=fields[key];
        if (typeof value==='boolean') el.checked=value;
        else el.value=value;
        el.change({isTrusted});
    }
    const options=['fixedReuse','adaptiveReuse'];
    const enabled=()=>options.filter(key=>Object.hasOwn(sessionSettings(ctx),key));
    assert.equal(fields['dynamic-options'].hidden,true);
    for (const key of options) {
        assert.equal(fields[key].disabled,true);
        change(key,true);
        assert.equal(fields[key].checked,false);
    }
    assert.equal(ctx.saved,0);
    change('reuseMode','dynamic');
    assert.equal(fields['dynamic-options'].hidden,false);
    assert.deepEqual(enabled(),[]);
    for (const key of options) {
        assert.equal(fields[key].disabled,false);
        change(key,true,false);
        assert.equal(fields[key].checked,false);
    }
    assert.equal(ctx.saved,1);
    change('fixedReuse',true);
    assert.deepEqual(enabled(),['fixedReuse']);
    assert.match(fields['policy-badge'].textContent,/^8 轮/);
    change('adaptiveReuse',true);
    assert.deepEqual(enabled(),options);
    assert.equal(sessionSettings(ctx).adaptiveReuse,true);
    assert.match(fields['policy-badge'].textContent,/^16 轮/);
    assert.match(fields['reuse-note'].textContent,/16 轮/);
    change('maxRounds','6');
    assert.match(fields['reuse-note'].textContent,/6 轮/);
    change('maxRounds','12');
    assert.match(fields['policy-badge'].textContent,/^12 轮/);
    for (const mode of ['strict','memory']) {
        change('reuseMode',mode);
        assert.equal(fields['dynamic-options'].hidden,true);
        assert.deepEqual(enabled(),[]);
        assert.equal(ctx.extensionSettings.agy_local.fixedReuse,true);
        assert.equal(ctx.extensionSettings.agy_local.adaptiveReuse,true);
    }
    assert.match(fields['policy-badge'].textContent,/^8 轮/);
    change('reuseMode','dynamic');
    assert.ok(options.every(key=>fields[key].checked));
    change('fixedReuse',false);
    assert.deepEqual(enabled(),['adaptiveReuse']);
    change('adaptiveReuse',false);
    assert.deepEqual(enabled(),[]);
    assert.equal(ctx.extensionSettings.agy_local.kokMode,'text');
    Object.assign(ctx.extensionSettings.agy_local,{fixedReuse:'true',adaptiveReuse:1});
    assert.deepEqual(enabled(),[]);
});

function submit(fullBytes,sentBytes,{reuse=false,reason='设定或历史内容变化',diagnostic='',blocked=false,failed=false}={}) {
    const request={turn:'test',model:'privateModel'};
    const metrics={limit:188000,fullBytes,sentBytes,round:reuse?2:1,maxRounds:8,reason,diagnostic};
    observe({event:'start',reuse,metrics},request);
    observe({event:failed?'error':'done',blocked,usage:{inputTokens:4000,cachedReadTokens:0}},request);
}

test('本地字节差额按全量合计加权，CLI 读取为零不影响本地统计',t=>{
    const {fields}=setup(t);
    assert.equal(fields.transfer.hidden,true);
    submit(1000,1000,{reason:'首次发送'});
    assert.equal(fields['transfer-difference'].textContent,'少发 0 B（0%）');
    submit(9000,900,{reuse:true,reason:'沿用会话'});
    assert.equal(fields.transfer.hidden,false);
    assert.equal(fields['transfer-current'].textContent,'本轮实发 900 B / 全量 9.0 kB');
    assert.equal(fields['transfer-difference'].textContent,'少发 8,100 B（90%）');
    assert.equal(fields['transfer-total'].textContent,'2 轮合计 · 实发 1.9 kB / 全量 10.0 kB');
    assert.equal(fields['transfer-rate'].textContent,'少发 8,100 B（81%）');
    assert.equal(fields['reuse-text'].textContent,'50%');
    assert.equal(fields['read-text'].textContent,'0%');
    fields.clear.click();
    assert.equal(fields.transfer.hidden,true);
    assert.equal(fields['transfer-rate'].textContent,'');
});

test('分片开销计入实发，失败、拦截、缺失和非法数值不计入字节合计',t=>{
    const {fields}=setup(t);
    submit(200000,201000);
    assert.equal(fields['transfer-difference'].textContent,'多发 1,000 B（0.5%）');
    submit(188000,0,{failed:true});
    submit(188000,188000,{blocked:true});
    submit(0,200);
    submit(200,'100');
    submit(200,-1);
    submit(1500,undefined);
    assert.equal(fields['transfer-current'].textContent,'本轮未计入统计');
    assert.equal(fields['transfer-difference'].textContent,'');
    assert.equal(fields['transfer-rate'].textContent,'多发 1,000 B（0.5%）');
    assert.match(fields['transfer-total'].textContent,/^1 轮合计/);
});

test('仅按近 20 轮成功全量统计常见原因，变化的系统段可提示排查世界书',t=>{
    const {fields}=setup(t);
    submit(10000,10000,{reason:'首次发送'});
    submit(1000,1000,{diagnostic:'第 1 条系统模板来源变化'});
    assert.match(fields['cache-reason'].textContent,/检查世界书触发条件和 EJS/);
    submit(1000,1000);
    submit(1000,1000,{reason:'重生成'});
    submit(1000,1000,{reason:'重生成',blocked:true});
    submit(1000,1000,{reason:'重生成',failed:true});
    assert.equal(fields['cache-reason'].textContent,'常见全量原因 · 设定或历史内容变化（2 次）');
    for(let i=0;i<20;i++) submit(1000,50,{reuse:true,reason:'沿用会话'});
    assert.equal(fields['cache-reason'].textContent,'');
    assert.equal(fields['transfer-total'].textContent,'20 轮合计 · 实发 1.0 kB / 全量 20.0 kB');
    assert.equal(fields['transfer-rate'].textContent,'少发 19,000 B（95%）');
});

test('动态提示诊断区分世界书和 EJS，历史和脱敏复制保持一致',async t=>{
    const {fields,clipboard}=setup(t);
    const raw='已核对原始聊天 · 已更新 1 段世界书关联提示 · 已更新 2 段 EJS 系统提示 · '+ 'f'.repeat(64);
    submit(78000,400,{reuse:true,reason:'沿用会话',diagnostic:raw});
    const shown='已核对原始聊天 · 已更新 1 段世界书关联提示 · 已更新 2 段 EJS 系统提示 · [已隐藏]';
    assert.equal(fields['cache-diagnostic'].textContent,shown);
    assert.equal(fields['turn-diagnostic'].textContent,shown);
    let log;
    clipboard.writeText=async text=>{log=text;};
    await fields['copy-diagnostics'].click({isTrusted:true});
    assert.ok(log.includes(shown));
    assert.doesNotMatch(log,/privateModel|f{64}/);
});

test('每轮输入与 CLI 读取占比保留各自轮次，合计按 Token 加权，复制不含请求正文',async t=>{
    const {fields,clipboard}=setup(t);
    const send=(inputTokens,cachedReadTokens,{partialUsage=false,failed=false}={})=>{
        const request={turn:'privateId',model:'privateModel'};
        observe({event:'start',metrics:{limit:188000,partialUsage}},request);
        observe({event:failed?'error':'done',usage:{inputTokens,cachedReadTokens},answer:'privateText'},request);
    };
    send(12000,0);
    assert.match(fields['cache-usage'].textContent,/本轮输入 12,000 Token .*读取占比（估算）0%/);
    send(4000,8000);
    assert.match(fields['cache-usage'].textContent,/本轮输入 4,000 Token .*读取占比（估算）66\.7%/);
    assert.equal(fields['read-text'].textContent,'33.3%');
    fields.seek.input({target:{value:'0'}});
    assert.match(fields['turn-read'].textContent,/）0%$/);
    assert.match(fields['cache-usage'].textContent,/66\.7%$/);
    send(undefined,22);
    assert.match(fields['cache-usage'].textContent,/本轮输入 — Token .*）—$/);
    send(20,110,{partialUsage:true});
    send(20,110,{failed:true});
    send(0,0);
    send(-1,4);
    assert.equal(fields['read-text'].textContent,'33.3%');
    let log;
    clipboard.writeText=async text=>{log=text;};
    await fields['copy-diagnostics'].click({isTrusted:true});
    assert.match(log,/本轮输入 4000 Token .*读取占比（估算）66\.7%/);
    assert.match(log,/本轮输入 12000 Token .*读取占比（估算）0%/);
    assert.equal(log.match(/读取占比（估算）—/g).length,5);
    assert.doesNotMatch(log,/private|NaN|Infinity|-1 Token/);
    send(9000,1);
    assert.match(fields['cache-usage'].textContent,/<0\.1%$/);
    send(1,9000);
    assert.match(fields['cache-usage'].textContent,/>99\.9%$/);
    fields.clear.click();
    assert.equal(fields['cache-usage'].textContent,'');
    assert.equal(fields['turn-read'].textContent,'');
});

function record(n) {
    const request={turn:'privateId'+n,model:'privateModel'};
    const metrics={limit:188000,fullBytes:78000,sentBytes:450,round:2,maxRounds:8,
        reason:n%2?'沿用会话':'设定或历史内容变化',diagnostic:'记录 '+n+'\n消息位置 '+n,
        debug:'privateMetric',digest:'a'.repeat(64)};
    observe({event:'start',reuse:Boolean(n%2),metrics},request);
    observe({event:'done',answer:{content:'privateMessage'},usage:{cachedReadTokens:0,cachedWriteTokens:2,totalTokens:1234567}},request);
}

test('最近一轮与选中轮次独立显示，剪贴板只按时间顺序写出近 20 轮脱敏诊断',async t=>{
    const {fields,clipboard}=setup(t);
    const copy=fields['copy-diagnostics'].click;
    let log='';
    clipboard.writeText=async text=>{log=text;};
    for(let i=1;i<=21;i++)record(i);
    fields.seek.input({target:{value:'0'}});
    assert.equal(fields['cache-diagnostic'].textContent,'记录 21\n消息位置 21');
    assert.equal(fields['turn-diagnostic'].textContent,'记录 2\n消息位置 2');
    await copy({isTrusted:false});
    assert.equal(log,'');
    await copy({isTrusted:true});
    assert.equal(log.split('\n\n').length,20);
    assert.match(log,/全量 · 第 2 \/ 8 轮 · 设定或历史内容变化\n记录 2\n/);
    assert.match(log,/增量 · 第 2 \/ 8 轮 · 沿用会话\n记录 21\n/);
    assert.match(log,/发送 450 B · 全量 78000 B · 缓存读取 0 · 写入 2/);
    assert.doesNotMatch(log,/private|a{64}|1234567|记录 1\n/);
    assert.match(fields['log-note'].textContent,/已复制.*20 轮/);
});

test('剪贴板不可用时选中可手动复制的文本，清空统计后不再保留诊断',async t=>{
    const {fields,clipboard}=setup(t);
    const request={turn:'privateId'};
    const hash='f'.repeat(64);
    observe({event:'start',metrics:{reason:'首次发送',diagnostic:'<b>标签</b> '+hash,round:1}},request);
    observe({event:'done'},request);
    assert.equal(fields['cache-diagnostic'].textContent,'<b>标签</b> [已隐藏]');
    clipboard.writeText=async()=>{throw new Error('privateError');};
    await fields['copy-diagnostics'].click({isTrusted:true});
    const area=fields['log-text'];
    assert.equal(area.hidden,false);
    assert.ok(area.focused && area.selected);
    assert.match(area.value,/首次发送[\s\S]*缓存读取 —/);
    assert.doesNotMatch(area.value,/private|f{64}/);
    fields.clear.click();
    assert.equal(area.value,'');
    assert.equal(fields.diagnostics.hidden,true);
    assert.equal(fields['cache-diagnostic'].textContent,'');
    assert.equal(fields['turn-diagnostic'].textContent,'');
});
