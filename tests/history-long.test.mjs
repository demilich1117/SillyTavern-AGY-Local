import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Conversation } from '../plugins/agy-local/conversation.mjs';
import { historyBounds, longHistory, savedReply } from '../public/scripts/extensions/third-party/agy-local/history.js';
import { loadHost, skipHost } from './fixtures/integrations.mjs';

const host=await loadHost();
const row=(role,content)=>({role,content});
const user=mes=>({is_user:true,name:'玩家',mes});
const ai=mes=>({is_user:false,name:'助手',mes,swipe_id:0});
const player='当轮原始输入';
const setup='固定的可验证设定'.repeat(80);
const thirdParty='记忆插件的本轮提示';
const template=setup+'<%= weather %>';
const content='第一行\n第二行\n第三行\n本楼摘要';

function fixture(t,manager=true) {
    const ctx={chat:[ai('开场'),user('旧输入'),ai(content)],extensionSettings:{},chatCompletionSettings:{}};
    const sent=[], scope=randomUUID();
    const conversation=new Conversation({
        async open(){return {id:randomUUID()};},
        async close(){},
        async send(id,prompt){
            sent.push(prompt);
            return {text:'待过滤部分\n保留部分'+sent.length+'\n当轮摘要'+sent.length,stopReason:'end_turn'};
        },
    },undefined,host);
    t.after(()=>conversation.reset());
    let receipt;
    async function run({editedTemplate=false,change,mode='dynamic',dropReceipt=false}={}) {
        const turn=randomUUID(), index=sent.length+1;
        ctx.chat.push(user(player+index));
        const history=ctx.chat.map((m,i)=>row(m.is_user?'user':'assistant',
            i===2 && index>1 ? '本楼摘要' : m.mes.replace('待过滤部分\n','')));
        history.splice(-1,0,row('system',thirdParty+index));
        const messages=[row('system',setup+(manager?index:'固定')), ...history,
            row('system','尾注'+index),row('assistant','预填'+index),row('system','结尾'+index)];
        const collection=messages.map((m,i)=>({...m,identifier:i>0 && i<=history.length ? 'chatHistory-'+i : 'preset-'+i}));
        collection[0].content=template+(editedTemplate?'已改模板':'');
        collection[2].content='旧输入';
        collection.at(-5).content='<%= localPrompt %>';
        change?.(messages);
        const pm=manager ? {messages:{collection}} : undefined;
        const bounds=historyBounds(pm?.messages,messages,ctx.chat);
        const historyHint=await longHistory(ctx,messages,'normal',mode,pm,dropReceipt?undefined:receipt,bounds);
        assert.ok(historyHint?.long);
        assert.equal(historyHint.compactFrom,null);
        assert.doesNotMatch(JSON.stringify(historyHint),/旧输入|当轮原始输入|开场|记忆插件|设定|weather/);
        const frames=[];
        await conversation.run({scope,type:'normal',turn,model:'offline',processing:'strict',messages,
            settings:{reuseMode:mode},historyHint},new AbortController().signal,f=>frames.push(f));
        ctx.chat.push(ai('保留部分'+index+'\n当轮摘要'+index));
        receipt=savedReply(ctx.chat,turn);
        return frames[0];
    }
    return {ctx,sent,run,conversation};
}

test('原聊天校验、EJS 来源和实际 strict 转换联合核对，只补发新值与本轮内容',{skip:skipHost},async t=>{
    for(const manager of [true,false]){
        const {run,sent,conversation}=fixture(t,manager);
        await run();
        for(let i=2;i<=3;i++){
            const {reuse,metrics}=await run();
            assert.ok(reuse,metrics.diagnostic);
            assert.match(metrics.diagnostic,/仅精简原文/);
            if(manager) {
                assert.match(metrics.diagnostic,/EJS/);
                assert.match(sent[0],/\[动态系统段 1\]/);
                assert.match(sent.at(-1),/\[动态系统段 1 更新/);
                assert.ok(sent.at(-1).includes(setup+i));
                assert.ok(!sent.at(-1).includes(setup+(i-1)));
            } else assert.ok(!sent.at(-1).includes(setup));
            for(const prefix of [player,thirdParty,'尾注','预填','结尾']){
                assert.ok(sent.at(-1).includes(prefix+i));
                assert.ok(!sent.at(-1).includes(prefix+(i-1)));
            }
            assert.doesNotMatch(sent.at(-1),/旧输入|开场|本楼摘要|当轮摘要|待过滤部分|保留部分/);
            assert.doesNotMatch(JSON.stringify([conversation.session,metrics]),/记忆插件|旧输入|开场|本楼摘要|待过滤部分|保留部分|设定|weather/);
        }
    }
});

test('模板渲染后额外插入同角色系统段时不把模板来源错配给新系统段',async()=>{
    const ctx={chat:[ai('开场'),user(player)]};
    const source=[row('system',template),row('assistant','开场'),row('user',player)];
    const manager={messages:{collection:source.map((m,i)=>({...m,identifier:i?'chatHistory-'+i:'system'}))}};
    const updated=[row('system','额外前置内容'),row('system','渲染值'),...source.slice(1)];
    const bounds=historyBounds(manager.messages,updated,ctx.chat);
    assert.equal(bounds,undefined);
    const hint=await longHistory(ctx,updated,'normal','dynamic',manager,undefined,bounds);
    assert.equal(hint.long.templates,undefined);
    assert.equal(hint.compactFrom,null);
});

test('编辑被隐藏的正文、切换候选、丢失回执或修改 EJS 源码都重建',{skip:skipHost},async t=>{
    for (const change of ['hidden','answer','swipe','lost','source']) {
        const {ctx,run}=fixture(t);
        await run();
        if (change==='hidden') ctx.chat[2].mes='更改被隐藏的段落\n本楼摘要';
        if (change==='answer') ctx.chat.at(-1).mes='当轮摘要1';
        if (change==='swipe') ctx.chat.at(-1).swipe_id=1;
        const next=await run({editedTemplate:change==='source',dropReceipt:change==='lost'});
        assert.equal(next.reuse,false,change);
        assert.ok(next.metrics.diagnostic);
        assert.doesNotMatch(next.metrics.diagnostic,/被隐藏的段落|当轮摘要1|[0-9a-f]{32}/);
    }
});

test('无法确定真实玩家或历史角色时，不用猜测的定位；严格模式不使用回退边界',async()=>{
    const ctx={chat:[user('问题'),ai(content),user(player)]};
    const messages=[row('user','问题'),row('assistant','本楼摘要'),row('user',player)];
    assert.equal(await longHistory(ctx,messages,'normal','strict'),undefined);
    assert.equal(await longHistory(ctx,[...messages,row('user','附加指令')],'normal','dynamic'),undefined);
    assert.equal(await longHistory(ctx,[row('assistant','伪装'),...messages.slice(1)],'normal','dynamic'),undefined);
    assert.equal(await longHistory(ctx,messages,'impersonate','dynamic'),undefined);
    assert.equal((await longHistory(ctx,messages,'normal','memory')).compactFrom,null);
});

test('严格复用诊断只提供位置、角色和字节数，不包含原文或指纹',async t=>{
    const c=new Conversation({async open(){return {id:randomUUID()};},async close(){},
        async send(){return {text:'保密回答',stopReason:'end_turn'};}});
    t.after(()=>c.reset());
    const scope=randomUUID();
    const old=[row('system','私有设定'),row('assistant','保密的第一行\n摘要'),row('user','提问甲')];
    const next=[old[0],row('assistant','摘要'),old[2],row('assistant','保密回答'),row('user','提问乙')];
    const starts=[];
    for (const messages of [old,next]) await c.run({scope,type:'normal',turn:randomUUID(),model:'offline',messages,
        historyHint:{start:1,end:messages.length,count:messages.length}},new AbortController().signal,
    f=>{if(f.event==='start') starts.push(f);});
    const {reuse,metrics}=starts.at(-1);
    assert.equal(reuse,false);
    assert.match(metrics.diagnostic,/第 2 条助手消息.*→ 6 字节/);
    assert.doesNotMatch(JSON.stringify(metrics),/保密|私有|提问|[0-9a-f]{32}/);
});
