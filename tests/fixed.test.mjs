import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Conversation} from '../plugins/agy-local/conversation.mjs';
import {remember} from '../plugins/agy-local/fixed.mjs';
import {renderedHistory,savedReply} from '../public/scripts/extensions/third-party/agy-local/history.js';
import {fixedHints} from '../public/scripts/extensions/third-party/agy-local/fixed.js';
import {loadHost,skipHost} from './fixtures/integrations.mjs';

const host=await loadHost();
const fixed='保持人物语言习惯。'.repeat(80), secondary='观察周围环境。'.repeat(72);
const macro='天气 {{time}}'.repeat(80);
const format='输出格式与代码块'.repeat(70);
const system=content=>({role:'system',content});
function fixture(t,converter=rows=>rows) {
    let receipt, sent, n=0, scope=randomUUID();
    const prompts=['main','chatHistory','rules','weather','secondary','format','prefill'].map((identifier,i)=>({
        identifier,role:i===6?'assistant':'system',injection_position:0,
        content:['开头',undefined,fixed,macro,secondary,format,'助手预填'][i],
    }));
    const order=prompts.map(({identifier})=>({identifier,enabled:true}));
    const config={prompts,preset_settings_openai:'原预设',prompt_order:[{order}]};
    const ctx={chat:[{is_user:false,mes:'开场'}],chatCompletionSettings:config,
        characterId:0,characters:[{avatar:'A.png',data:{name:'甲'}},{avatar:'B.png',data:{name:'乙'}}]};
    const c=new Conversation({
        async open(){return {id:randomUUID()};},async close(){},
        async send(id,prompt){
            sent=prompt;
            return {text:'回复'+n,stopReason:'end_turn',usage:{inputTokens:1300,cachedReadTokens:1500*(n-1)}};
        },
    },undefined,converter);
    t.after(()=>c.reset());
    async function run({body=prompts[2].content,secondaryText=secondary,source,player,options={},tamper,tools=false}={}){
        const turn=randomUUID();
        n++;
        ctx.chat.push({is_user:true,mes:player??'输入'+n});
        const history=ctx.chat.map(m=>({role:m.is_user?'user':'assistant',content:m.mes}));
        const tail=['临时指令'+n,body,'天气'+n,secondaryText,format].filter(Boolean).join('\n');
        const messages=[system('开头'),...history,system(tail),{role:'assistant',content:'助手预填'+n}];
        const collection=messages.map((m,i)=>({...m,identifier:!i?'main':i<=history.length?'chatHistory-'+i:i===messages.length-2?'rules':'prefill'}));
        if (source!==undefined) collection.at(-2).content=source;
        const manager={messages:{collection},getPromptOrderForCharacter:()=>order};
        const settings={reuseMode:'dynamic',fixedReuse:true,adaptiveReuse:true,...options};
        const request={messages,settings,type:'normal',processing:'strict',...(tools?{tools:[{}]}:{})};
        const prepared=await renderedHistory(ctx,request,manager,receipt);
        const hint=prepared.historyHint;
        const proof=await fixedHints(ctx,request,manager,hint);
        if (tools) return proof;
        if (tamper) tamper(proof);
        hint.long.fixed=proof;
        assert.doesNotMatch(JSON.stringify(proof??{}),/人物语言|开场|原预设|A.png|天气/);
        let start;
        await c.run({...request,...prepared,model:'test',turn,scope},new AbortController().signal,
            frame=>{if(frame.event==='start')start=frame;});
        ctx.chat.push({is_user:false,mes:'回复'+n});
        receipt=savedReply(ctx.chat,turn);
        return {...start,sent,proof,tail};
    }
    return {run,config,ctx,c,switchChat(){scope=randomUUID();receipt=undefined;ctx.chat=[{is_user:false,mes:'另一开场'}];}};
}

test('严格后处理合并用户和尾注后仍原位引用，展开可逆，动态、格式与预填保持原文',{skip:skipHost},async t=>{
    const {run,c}=fixture(t,host);
    const a=await run(), b=await run();
    assert.equal(a.reuse,false);
    assert.equal(a.proof.spans.length,2);
    assert.match(a.metrics.diagnostic,/标记 2 条固定提示/);
    assert.ok(a.sent.includes(fixed) && a.sent.includes(secondary));
    assert.equal(b.reuse,true);
    assert.match(b.metrics.diagnostic,/原位引用 2 条固定提示，少发 \d+ B/);
    assert.ok(!b.sent.includes(fixed) && !b.sent.includes(secondary));
    const expanded=b.sent.replace(/【AGY固定 F2 本轮在此引用全文】/g,fixed)
        .replace(/【AGY固定 F4 本轮在此引用全文】/g,secondary);
    assert.ok(expanded.includes(b.tail));
    assert.match(expanded,/输入2[\s\S]*临时指令2[\s\S]*天气2[\s\S]*助手预填2/);
    assert.ok(expanded.includes(format));
    assert.ok(b.metrics.sentBytes<a.metrics.sentBytes);
    assert.doesNotMatch(JSON.stringify([...c.profiles].map(([p,v])=>[p,[...v]])),/语言|预设|甲|输入|天气/);
});

test('消失或被改写的固定条目立即发实际内容，连续三次重新确认后才恢复引用',async t=>{
    const {run}=fixture(t);
    await run();
    assert.match((await run()).sent,/F2 本轮/);
    const changed=await run({body:'变动的条目'});
    assert.ok(changed.reuse && changed.sent.includes('变动的条目'));
    assert.doesNotMatch(changed.sent,/F2 本轮/);
    assert.match(changed.sent,/F4 本轮/);
    for(let j=0;j<2;j++){
        const pending=await run();
        assert.ok(pending.sent.includes(fixed));
        assert.match(pending.metrics.diagnostic,/继续观察/);
    }
    assert.match((await run()).sent,/F2 本轮/);
});

test('首轮没有出现的规则在本次会话内稳定三轮后发完整定义，下轮才引用',async t=>{
    const {run}=fixture(t);
    await run({body:''});
    for (let i=0;i<2;i++) {
        const current=await run();
        assert.ok(current.sent.includes(fixed));
        assert.doesNotMatch(current.sent,/AGY固定 F2/);
    }
    const marked=await run();
    assert.ok(marked.sent.includes(fixed));
    assert.match(marked.sent,/AGY固定 F2 原文开始/);
    assert.match(marked.sent,/F4 本轮/);
    assert.match((await run()).sent,/F2 本轮/);
});

test('换卡、换预设、编辑有效内容、切回旧卡、切换聊天均从完整定义开始，学习记录隔离',async t=>{
    const {run,c,ctx,config,switchChat}=fixture(t);
    const a=await run();
    await run({body:''});
    ctx.characterId=1;
    const b=await run();
    assert.notEqual(b.proof.profile,a.proof.profile);
    assert.equal(b.reuse,false);
    assert.ok(b.sent.includes(fixed));
    assert.match((await run()).sent,/F2 本轮/);
    ctx.characterId=0;
    const back=await run();
    assert.equal(back.reuse,false);
    assert.equal(back.proof.profile,a.proof.profile);
    assert.ok(back.sent.includes(fixed));
    assert.ok((await run()).sent.includes(fixed));
    assert.match((await run()).sent,/F2 本轮/);
    config.preset_settings_openai='另一个预设';
    const next=await run();
    assert.equal(next.reuse,false);
    assert.ok(next.sent.includes(fixed));
    assert.notEqual(next.proof.profile,a.proof.profile);
    config.prompts[2].content='新的要求'.repeat(180);
    const edited=await run();
    assert.equal(edited.reuse,false);
    assert.ok(edited.sent.includes(config.prompts[2].content));
    assert.equal(c.profiles.size,4);
    switchChat();
    const fresh=await run();
    assert.equal(fresh.reuse,false);
    assert.ok(fresh.sent.includes(config.prompts[2].content));
    await c.reset();
    assert.equal(c.profiles.size,4);
    await c.forget();
    assert.equal(c.profiles.size,0);
});

test('来源不明、重复、触发器、工具、格式、标记冲突、无效位置和关闭开关均回退',async t=>{
    for(const mode of ['source','duplicate','trigger','tools','format','markup','macro','misaligned','off','collision','player']){
        const {run,config}=fixture(t);
        const request={};
        if(mode==='source')request.source='来自另一个扩展的内容';
        if(mode==='duplicate')request.body=fixed+'\n'+fixed;
        if(mode==='trigger')config.prompts[2].injection_trigger=['normal'];
        if(mode==='format')config.prompts[2].name='输出格式';
        if(mode==='markup')config.prompts[2].content='<section>\n'+fixed;
        if(mode==='macro')config.prompts[2].content='<%= weather %>'+fixed;
        if(mode==='off')request.options={fixedReuse:false};
        if(mode==='collision')request.player='【AGY固定 F2】';
        if(mode==='player')request.player=fixed;
        if(mode==='misaligned')request.tamper=proof=>{proof.spans[0].row=-1;};
        if(mode==='tools'){assert.equal(await run({tools:true}),undefined);continue;}
        await run(request);
        const next=await run(request);
        assert.doesNotMatch(next.sent,/F2 本轮/,mode);
        assert.ok(next.sent.includes(fixed),mode);
    }
});

test('学习最多保留十六组来源，重复使用会更新最近访问顺序',()=>{
    const profiles=new Map();
    for(let i=1;i<=16;i++)remember(profiles,'slot'+i,new Map());
    remember(profiles,'slot1',new Map());
    remember(profiles,'slot17',new Map());
    assert.equal(profiles.size,16);
    assert.equal(profiles.has('slot1'),true);
    assert.equal(profiles.has('slot2'),false);
});
