import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Conversation } from '../plugins/agy-local/conversation.mjs';
import { loadHost, skipHost } from './fixtures/integrations.mjs';

const host=await loadHost();
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const user=content=>({role:'user',content});
const assistant=content=>({role:'assistant',content});
const system=content=>({role:'system',content});
const original='旧回答首行\n旧回答中行\n旧回答末行';
const shorter='旧回答首行\n旧回答末行';
const template=digest('天气报告\n<%= weather %>\n报告结束');

// Keep the saved chat separate from the prompt rendered by the host. The
// host can filter lines in its prompt without changing the saved messages.
function fixture(t,processing,reuseMode,maxRounds=48) {
    const saved=[user('旧问题'),assistant(original)];
    const scope=randomUUID(), sent=[];
    let previous;
    const conversation=new Conversation({
        async open() { return {id:randomUUID()}; },
        async close() {},
        async send(id,prompt) {
            sent.push({id,prompt});
            const n=sent.length;
            return {text:'回复首行'+n+'\n回复中行'+n+'\n回复末行'+n,stopReason:'end_turn'};
        },
    },undefined,processing ? host : undefined);
    t.after(()=>conversation.reset());
    async function run({prefix='固定设定',source,injection,render,changeProof}={}) {
        const n=sent.length+1, turn=randomUUID();
        const long=previous ? {previous,before:digest(saved.slice(0,-1))} : {};
        saved.push(user('新问题'+n));
        long.through=digest(saved);
        if (source) long.templates={'0':source};
        changeProof?.(long);
        const history=structuredClone(saved);
        render?.(history);
        if (injection) history.splice(-1,0,system(injection));
        const messages=[system(prefix),...history,system('本轮尾注'+n),assistant('助手预填'+n)];
        const historyHint={start:1,end:1+history.length,count:messages.length,long};
        const events=[];
        await conversation.run({turn,scope,type:'normal',model:'offline',actor:'甲',player:'乙',
            settings:{maxRounds,...(reuseMode ? {reuseMode} : {})},processing,messages,historyHint},
        new AbortController().signal,event=>events.push(event));
        saved.push(assistant(events.at(-1).answer.content));
        previous=turn;
        const {reuse,metrics}=events[0];
        assert.equal(metrics.sentBytes,Buffer.byteLength(sent.at(-1).prompt));
        return {reuse,metrics,...sent.at(-1)};
    }
    return {run,saved};
}

for (const processing of ['', 'strict']) {
    const check=(title,fn)=>test((processing || '普通')+' · '+title,{skip:processing ? skipHost : false},fn);

    check('长线允许旧回答及刚收到的回复被过滤整行，原聊天仍保持不变',async t=>{
        for (const mode of ['memory','dynamic']) {
            const {run}=fixture(t,processing,mode);
            const first=await run();
            assert.equal(first.reuse,false);
            const second=await run({render:rows=>{
                rows[1].content=shorter;
                rows[3].content='回复首行1\n回复末行1';
            }});
            assert.equal(second.reuse,true,second.metrics.reason);
            assert.equal(second.id,first.id);
            assert.match(second.prompt,/新问题2[\s\S]+本轮尾注2[\s\S]+助手预填2/);
            assert.doesNotMatch(second.prompt,/固定设定|旧问题|旧回答|新问题1|回复首行|本轮尾注1/);
            const third=await run({render:rows=>{
                rows[1].content='旧回答末行';
                rows[3].content='回复末行1';
            }});
            assert.equal(third.reuse,true,third.metrics.reason);
            assert.equal(third.metrics.round,3);
        }
        const strict=fixture(t,processing);
        await strict.run();
        assert.equal((await strict.run({render:rows=>{rows[1].content=shorter;}})).reuse,false);
    });

    check('动态模式重发同源 EJS 的完整新值和当轮注入，保留输入与尾注顺序',async t=>{
        const {run}=fixture(t,processing,'dynamic');
        const first=await run({prefix:'天气报告\n晴天\n报告结束',source:template,injection:'旧位置'});
        const next=await run({prefix:'天气报告\n雨天\n报告结束',source:template,injection:'新位置'});
        assert.equal(next.reuse,true,next.metrics.reason);
        assert.equal(next.id,first.id);
        assert.ok(next.prompt.includes('天气报告\n雨天\n报告结束'));
        assert.match(next.prompt,/新位置[\s\S]+新问题2[\s\S]+本轮尾注2[\s\S]+助手预填2/);
        assert.doesNotMatch(next.prompt,/晴天|旧位置|旧问题|旧回答|新问题1|回复首行|本轮尾注1/);
        for (const text of ['雨天','新位置','新问题2','本轮尾注2','助手预填2']) {
            assert.equal(next.prompt.split(text).length,2,text);
        }
    });

    check('长线拒绝改写、添加、截断、调序或重复旧回答中的行',async t=>{
        for (const altered of ['改写摘要',original+'\n新增摘要','旧回答首','旧回答末行\n旧回答首行','旧回答首行\n旧回答首行']) {
            const {run}=fixture(t,processing,'memory');
            const first=await run();
            const next=await run({render:rows=>{rows[1].content=altered;}});
            assert.equal(next.reuse,false,altered);
            assert.notEqual(next.id,first.id);
            assert.ok(next.prompt.includes(altered));
        }
    });

    check('长线不能忽略玩家改写、上轮回复改写或实际聊天凭据不符',async t=>{
        for (const change of [
            {render:rows=>{rows[0].content='改过的旧问题';}},
            {render:rows=>{rows[3].content='改过的回复';}},
            {render:rows=>{rows.splice(-1,0,assistant('额外回复'));}},
            {changeProof:long=>{long.before=digest('已编辑的旧聊天');}},
            {changeProof:long=>{long.previous=randomUUID();}},
        ]) {
            const {run}=fixture(t,processing,'dynamic');
            await run();
            const next=await run(change);
            assert.equal(next.reuse,false);
            assert.match(next.prompt,/固定设定[\s\S]+新问题2/);
        }
    });

    check('系统前缀或模板来源变动必须重建，记忆模式不放宽动态段',async t=>{
        for (const [mode,first,next] of [
            ['dynamic',{}, {prefix:'新设定'}],
            ['dynamic',{source:template},{source:digest('另一模板'),prefix:'另一模板渲染结果'}],
            ['dynamic',{source:template},{prefix:'丢失来源'}],
            ['memory',{source:template},{source:template,prefix:'同模板新值'}],
            ['memory',{injection:'旧注入'},{injection:'新注入'}],
        ]) {
            const {run}=fixture(t,processing,mode);
            await run(first);
            assert.equal((await run(next)).reuse,false,mode+' '+JSON.stringify(next));
        }
    });

    check('长线最多八轮，尊重更低的会话上限',async t=>{
        for (const mode of ['memory','dynamic']) for (const limit of [48,2]) {
            const {run}=fixture(t,processing,mode,limit);
            const cap=Math.min(limit,8);
            for (let i=1;i<=cap+1;i++) {
                const next=await run();
                assert.equal(next.reuse,i>1 && i<=cap,mode+' 第 '+i+' 轮');
                assert.equal(next.metrics.round,i<=cap ? i : 1);
            }
        }
    });
}
