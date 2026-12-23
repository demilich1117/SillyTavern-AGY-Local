import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {preferences} from '../plugins/agy-local/capacity.mjs';
import {Conversation} from '../plugins/agy-local/conversation.mjs';
import {adaptiveReason,adaptiveState,limitFor} from '../plugins/agy-local/reuse.mjs';
import {historyBounds,longHistory,savedReply} from '../public/scripts/extensions/third-party/agy-local/history.js';

const settings={reuseMode:'dynamic',adaptiveReuse:true,maxRounds:48};
const turn={settings,long:{}};
const report=n=>({inputTokens:1_000,cachedReadTokens:1_000*(n-1)});

test('自适应与固定提示复用仅在动态模式显式开启，仍服从更小的用户上限',()=>{
    for(const reuseMode of [undefined,'strict','memory','dynamic']) {
        for(const value of [undefined,'true',1,false,true]) {
            const parsed=preferences({reuseMode,adaptiveReuse:value,fixedReuse:value});
            const enabled=reuseMode==='dynamic' && value===true;
            assert.equal(parsed.adaptiveReuse,enabled?true:undefined);
            assert.equal(parsed.fixedReuse,enabled?true:undefined);
            assert.equal(limitFor(parsed),enabled?16:parsed.reuseMode?8:48);
        }
    }
    assert.equal(limitFor({...settings,maxRounds:4}),4);
    assert.equal(limitFor({...settings,maxRounds:12}),12);
    assert.equal(adaptiveState(null,{settings:{reuseMode:'memory'}},report(1),{round:1,parts:1}),undefined);
});

test('用量不完整、分片、超限裁剪、上下文回落及历史校验中断都不延长本次会话',()=>{
    const metrics={round:1,parts:1};
    const prior={adaptive:adaptiveState(null,turn,report(1),metrics)};
    for(const [update,usage=report(2),extra={}] of [
        [{parts:2}],[{dropped:2}],[{partialUsage:true}],[{},{inputTokens:99}],[{},{cachedReadTokens:123}],
        [{},{inputTokens:0,cachedReadTokens:0}],[{},report(2),{long:undefined}],[{},{inputTokens:500,cachedReadTokens:0}],
    ]) {
        const next=adaptiveState(prior,{...turn,...extra},usage,{...metrics,round:2,...update});
        const state=adaptiveState({adaptive:next},turn,report(3),{...metrics,round:3});
        assert.ok(!adaptiveReason({adaptive:state,rounds:7},turn));
        assert.ok(adaptiveReason({adaptive:state,rounds:8},turn));
        assert.deepEqual(adaptiveState({adaptive:state},turn,report(1),metrics),prior.adaptive);
    }
});

// Exercise both the browser's receipt and the server's accepted history. A
// shrinking answer and a replaced EJS block must each be counted only once.
function fixture(t,{size=50,usage=report}={}) {
    const chat=[],scope=randomUUID();
    let n=0,receipt,answer;
    const c=new Conversation({
        async open(){return {id:randomUUID()};},
        async close(){},
        async send(){
            answer='正文'+ 'x'.repeat(size)+'\n摘要'+n;
            return {text:answer,stopReason:'end_turn',usage:usage(n)};
        },
    });
    t.after(()=>c.reset());
    return async (options={})=>{
        n++;
        const turn=randomUUID();
        chat.push({is_user:true,mes:'输入'+n});
        const messages=[
            {role:'system',content:'固定设定'.repeat(200)},
            {role:'system',content:'天气'+'y'.repeat(size)+n},
            ...chat.map(m=>({role:m.is_user?'user':'assistant',content:m.mes.split('\n').at(-1)})),
        ];
        const collection=messages.map((m,i)=>({...m,identifier:i<2?'system-'+i:'chatHistory-'+i}));
        collection[1].content='<%= weather %>';
        const manager={messages:{collection}};
        const hint=await longHistory({chat},messages,'normal','dynamic',manager,receipt,
            historyBounds(manager.messages,messages,chat));
        let frame;
        await c.run({scope,turn,type:'normal',model:'offline',messages,settings:{...settings,...options},historyHint:hint},
            new AbortController().signal,p=>{if(p.event==='start')frame=p;});
        chat.push({is_user:false,mes:answer});
        receipt=savedReply(chat,turn);
        return {...frame,state:c.session.adaptive};
    };
}

test('少量精简和系统更新可以延长到 16 轮，用户下调上限和中途关闭都即时生效',async t=>{
    const run=fixture(t);
    for(let i=1;i<=16;i++){
        const {metrics,reuse}=await run();
        assert.equal(metrics.maxRounds,16);
        assert.equal(metrics.round,i);
        assert.equal(reuse,i>1);
    }
    assert.equal((await run()).metrics.round,1);
    assert.equal((await run({maxRounds:1})).reuse,false);
    assert.equal((await run({adaptiveReuse:false})).reuse,false);
});

test('重建取决于已替换系统段及精简正文的累计字节数，重建后清零',async t=>{
    const run=fixture(t,{size:8_100});
    await run();
    for(let i=2;i<=9;i++){
        const {state,reuse}=await run();
        assert.ok(reuse);
        assert.equal(state.staleBytes,(i-1)*(2*8_100+14));
    }
    const {metrics,reuse,state}=await run();
    assert.equal(reuse,false);
    assert.match(metrics.diagnostic,/摘要精简和动态提示替换/);
    assert.equal(state.staleBytes,0);
    assert.doesNotMatch(JSON.stringify({metrics,state}),/正文|天气|固定设定/);
});

test('包括缓存的输入量按最近两次增长中的较大值预判，缺少 CLI 用量则保持八轮',async t=>{
    const totals=[10,30,50,70,90,112,135,137,20];
    for(const known of [true,false]) {
        const run=fixture(t,{usage:n=>known?{inputTokens:10_000,cachedReadTokens:totals[n-1]*1000-10_000}:undefined});
        for(let i=1;i<=8;i++) assert.equal((await run()).metrics.round,i);
        const {metrics,reuse}=await run();
        assert.equal(reuse,false);
        assert.match(metrics.diagnostic,known?/增长估算/:/读数不完整/);
    }
});
