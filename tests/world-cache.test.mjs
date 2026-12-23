import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Conversation} from '../plugins/agy-local/conversation.mjs';
import {loreRevision, renderedHistory, savedReply} from '../public/scripts/extensions/third-party/agy-local/history.js';
import {loadHost,skipHost} from './fixtures/integrations.mjs';

const host=await loadHost();
const mark='分隔世界书前后两个位置的预设原始段落。'.repeat(3);
const fixed='很长的固定设定'.repeat(700);
const description='固定角色卡描述'.repeat(80)+'\r\n'+'角色卡第二段'.repeat(80);
const closing='后置预设固定文字'.repeat(32);
const sys=content=>({role:'system',content});
const stored=(is_user,mes)=>({is_user,mes,swipe_id:0});
const buildBook=()=>({
    globalLore:[],personaLore:[],chatLore:[],
    characterLore:[
        {world:'书名',uid:0,position:0,content:'常驻世界书'},
        {world:'书名',uid:1,position:1,content:'条件甲 <%= weather %>',key:['甲']},
        {world:'书名',uid:2,position:1,content:'条件乙',key:['乙']},
        {world:'书名',uid:3,position:4,content:'深度注入'},
    ],
});

function fixture(t,{mode='dynamic',squash=true,ambiguous=false,detail=false}={}) {
    const prompts=['main','worldInfoBefore','separator','worldInfoAfter','chatHistory'].map((identifier,i)=>
        ({identifier,role:'system',content:[fixed,undefined,mark][i],injection_position:0}));
    if(detail) {
        prompts.splice(3,0,{identifier:'charDescription',marker:true,role:'system'});
        prompts.splice(5,0,{identifier:'closing',content:closing,role:'system'});
    }
    const order=prompts.map(({identifier})=>({identifier,enabled:true}));
    const chat=[stored(false,'开场')];
    const settings={squash_system_messages:squash,prompts,prompt_order:[{order}]};
    const ctx={chat,chatCompletionSettings:settings,characters:[{data:{description:detail?description:'原角色'}}],characterId:0};
    const book=buildBook(), sent=[], scope=randomUUID();
    const c=new Conversation({
        async open(){return {id:randomUUID()};},
        async close(){},
        async send(id,prompt){
            sent.push({id,prompt});
            return {text:'过滤掉的标记\n回复'+sent.length+'\n摘要'+sent.length,stopReason:'end_turn'};
        },
    },undefined,host);
    t.after(()=>c.reset());
    let receipt;
    async function run({choice,weather='晴',before='常驻世界书',lost=false,tools=false,processing='strict',
        fixedReuse=detail,newline='\n',mixed=false,extra=false}={}) {
        const n=sent.length+1,turn=randomUUID();
        chat.push(stored(true,'玩家输入'+n));
        const selected=choice??(n%2?1:2);
        const original=selected<0 ? '' : book.characterLore[selected].content;
        const active=original.replace('<%= weather %>',weather);
        const lore=lost?undefined:await loreRevision(book);
        const lead=[fixed,before,mark,ambiguous?mark:'',detail && description.replace('\r\n',newline),
            active,detail && closing].filter(Boolean).join(newline);
        const prefix=squash ? [sys(lead)] : [sys(fixed),sys(before),sys(mark),sys(active)];
        if(extra) prefix.push(sys('独立模板'+n));
        const history=chat.map((m,i)=>({role:m.is_user?'user':'assistant',
            content:!m.is_user && i && i<chat.length-4 ? m.mes.split('\n').at(-1) : m.mes}));
        history.splice(-1,0,sys('轮次注入'+n));
        const messages=[...prefix,...history,sys('尾注'+n),{role:'assistant',content:'助手预填'+n}];
        const collection=messages.map((m,i)=>({...m,identifier:i<prefix.length ? prompts[i].identifier :
            i<prefix.length+history.length?'chatHistory-'+i:'tail-'+i}));
        const world=collection[squash?0:prefix.length-1];
        world.content=world.content.replace(active,original);
        if(mixed) world.content=world.content.replace(/\r?\n/g,newline==='\n'?'\r\n':'\n');
        if(extra) collection[prefix.length-1].content='独立模板<%= n %>';
        const manager={messages:{collection},getPromptOrderForCharacter:()=>order};
        const request={messages,settings:{reuseMode:mode,fixedReuse},type:'normal',processing,...(tools?{tools:[{}]}:{})};
        const copy=structuredClone(messages);
        const prepared=await renderedHistory(ctx,request,manager,receipt,lore);
        assert.deepEqual(messages,copy);
        const hint=prepared.historyHint;
        assert.ok(hint.long);
        assert.equal(hint.count,prepared.messages.length);
        assert.equal(prepared.messages[hint.end-1].content,'玩家输入'+n);
        assert.equal(prepared.messages.slice(0,hint.start).map(m=>m.content).join(''),prefix.map(m=>m.content).join(''));
        assert.doesNotMatch(JSON.stringify(hint),/角色|书名|摘要|晴|条件|weather|玩家输入/);
        if(tools || processing==='single') return {hint};
        let first;
        await c.run({...request,...prepared,model:'test',turn,scope},new AbortController().signal,
            frame=>{if(frame.event==='start')first=frame;});
        chat.push(stored(false,'回复'+n+'\n摘要'+n));
        receipt=savedReply(chat,turn);
        return {...first,...sent.at(-1),hint};
    }
    return {run,book,ctx,prompts,order};
}

test('条件世界书、EJS、滚动楼层摘要共存，八轮只开一次会话且只补发发生变化的系统段',{skip:skipHost},async t=>{
    const {run}=fixture(t);
    const first=await run();
    assert.equal(first.reuse,false);
    assert.match(first.metrics.diagnostic,/已识别 2 段世界书关联提示/);
    assert.equal(first.hint.start,2);
    assert.match(first.prompt,/很长的固定设定[\s\S]+动态系统段 2[\s\S]+条件甲 晴/);
    for (let i=2;i<=8;i++) {
        const {id,reuse,prompt,metrics}=await run({weather:'雨'});
        assert.equal(reuse,true,metrics.diagnostic);
        assert.equal(id,first.id);
        assert.equal(metrics.round,i);
        assert.match(metrics.diagnostic,/已更新 1 段世界书关联提示/);
        assert.ok(metrics.sentBytes<metrics.fullBytes/2);
        assert.ok(prompt.includes(i%2?'条件甲 雨':'条件乙'));
        assert.ok(!prompt.includes(i%2?'条件乙':'条件甲'));
        assert.match(prompt,/动态系统段 2 更新/);
        assert.doesNotMatch(prompt,/很长的固定设定|开场|过滤掉的标记|回复\d|摘要\d/);
        for(const tag of ['轮次注入','玩家输入','尾注','助手预填'])assert.ok(prompt.includes(tag+i));
    }
    const rebuilt=await run();
    assert.notEqual(rebuilt.id,first.id);
    assert.match(rebuilt.prompt,/固定设定[\s\S]+摘要1/);
});

test('相同渲染值无需重发，第一段变化只更新第一段，第二段变化只更新第二段',{skip:skipHost},async t=>{
    const {run}=fixture(t);
    await run();
    const same=await run({choice:1});
    assert.ok(same.reuse);
    assert.doesNotMatch(same.prompt,/完整替换|常驻世界书|条件甲/);
    const first=await run({before:'新的前置条目'});
    assert.ok(first.reuse);
    assert.match(first.prompt,/动态系统段 1 更新[\s\S]*新的前置条目/);
    assert.doesNotMatch(first.prompt,/条件甲/);
    const second=await run({before:'新的前置条目',choice:1,weather:'雪'});
    assert.ok(second.reuse);
    assert.match(second.prompt,/动态系统段 2 更新[\s\S]*条件甲 雪/);
    assert.doesNotMatch(second.prompt,/新的前置条目/);
});

test('固定复用仅按整段预设和角色卡切分，前后世界书独立更新和撤销，模板偏移与换行保真',{skip:skipHost},async t=>{
    for (const newline of ['\n','\r\n']) {
        const {run}=fixture(t,{detail:true});
        const options={newline,mixed:true,extra:true};
        const first=await run(options);
        assert.equal(first.hint.start,6);
        assert.deepEqual(first.hint.long.worldSlots,[0,1,2,3,4]);
        assert.equal(Object.keys(first.hint.long.templates).length,6);
        assert.doesNotMatch(JSON.stringify(first.hint),/固定|角色卡|预设/);
        assert.match(first.prompt,/固定角色卡描述[\s\S]*条件甲 晴[\s\S]*后置预设固定文字/);
        const after=await run(options);
        assert.match(after.prompt,/动态系统段 4 更新[\s\S]*条件乙/);
        const before=await run({...options,before:'新前置条目',choice:2});
        assert.match(before.prompt,/动态系统段 2 更新[\s\S]*新前置条目/);
        assert.doesNotMatch(before.prompt,/条件乙/);
        const none=await run({...options,before:'',choice:-1});
        assert.match(none.prompt,/动态系统段 2 已清空[\s\S]*动态系统段 4 已清空/);
        const again=await run(options);
        assert.match(again.prompt,/常驻世界书[\s\S]*条件甲 晴/);
        for (const r of [after,before,none,again]) {
            assert.equal(r.reuse,true,r.metrics.diagnostic);
            assert.equal(r.id,first.id);
            assert.match(r.prompt,/动态系统段 6 更新[\s\S]*独立模板/);
            assert.doesNotMatch(r.prompt,/很长的固定设定|固定角色卡描述|预设原始段落|后置预设固定文字/);
            assert.match(r.prompt,/玩家输入[\s\S]*尾注[\s\S]*助手预填/);
        }
    }
});

test('细分模式保留来源核对与工具保护，重复分界、改卡、编辑世界书和关闭选项都安全回退',{skip:skipHost},async t=>{
    for (const obj of [{fixedReuse:false},{tools:true},{processing:'single'}]) {
        const {run}=fixture(t,{detail:true});
        assert.equal((await run(obj)).hint.start,obj.fixedReuse===false?2:1);
    }
    const duplicate=fixture(t,{ambiguous:true});
    assert.equal((await duplicate.run({fixedReuse:true})).hint.start,1);
    for(const target of ['card','book','preset']) {
        const {run,ctx,book,prompts}=fixture(t,{detail:true});
        const first=await run();
        if(target==='card')ctx.characters[0].data.description='修改后的描述';
        if(target==='book')book.characterLore[1].content='修改后的条目';
        if(target==='preset')prompts[5].content='修改过的预设';
        const next=await run();
        assert.equal(next.reuse,false,target);
        assert.notEqual(next.id,first.id);
    }
});

test('后置世界书从未触发到触发再到清空，明确撤销旧值且保持会话',{skip:skipHost},async t=>{
    const {run}=fixture(t);
    const initial=await run({choice:-1});
    const active=await run({choice:1});
    const cleared=await run({choice:-1});
    const stillEmpty=await run({choice:-1});
    assert.equal(initial.hint.start,2);
    for (const r of [active,cleared,stillEmpty]) {
        assert.equal(r.id,initial.id);
        assert.equal(r.reuse,true);
    }
    assert.match(active.prompt,/动态系统段 2 更新[\s\S]*条件甲/);
    assert.match(cleared.prompt,/动态系统段 2 已清空/);
    assert.doesNotMatch(cleared.prompt,/条件甲|很长的固定设定/);
    assert.doesNotMatch(stillEmpty.prompt,/动态系统段/);
});

test('原始书目、角色、预设、格式与聊天编辑均重建，缺少来源时不跨模板复用',{skip:skipHost},async t=>{
    for (const edit of ['book','card','preset','format','chat','missing']) {
        const {book,ctx,prompts,run}=fixture(t);
        const first=await run();
        if(edit==='book') book.characterLore[2].content='改写条件乙';
        if(edit==='card') ctx.characters[0].data.description='新角色';
        if(edit==='preset') prompts[0].content='改过的开头';
        if(edit==='format') ctx.chatCompletionSettings.wi_format='新格式';
        if(edit==='chat') ctx.chat[0].mes='改过的开场';
        const second=await run({lost:edit==='missing'});
        assert.equal(second.reuse,false,edit);
        if (['book','card','format'].includes(edit)) assert.match(second.metrics.diagnostic,/世界书原文、角色设定或格式/);
        if (edit==='missing') assert.match(second.metrics.diagnostic,/历史起点|世界书来源/);
        assert.notEqual(first.id,second.id,edit);
    }
});

test('独立世界书段允许换词条，重复分界保留整个系统段，未开启动态与工具封装时不拆消息',{skip:skipHost},async t=>{
    for(const options of [{squash:false},{ambiguous:true},{mode:'memory'}]){
        const {run}=fixture(t,options);
        const first=await run();
        assert.equal(first.hint.start,options.squash===false?4:1);
        const second=await run();
        assert.equal(second.reuse,!options.mode);
        assert.ok(second.prompt.includes('条件乙'));
        if(options.ambiguous)assert.ok(second.prompt.includes(fixed));
    }
    assert.equal((await fixture(t).run({tools:true})).hint.start,1);
    assert.equal((await fixture(t).run({processing:'single'})).hint.start,1);
});

test('世界书在条件过滤前取原始指纹，不记录深度注入、不修改书目或保留正文',async()=>{
    const a=buildBook(), b=structuredClone(a);
    const revision=loreRevision(a);
    a.characterLore.pop();
    a.characterLore[1].content='已渲染';
    assert.match(await revision,/^[\da-f]{64}$/);
    assert.equal(await revision,await loreRevision(b));
    b.characterLore[3].content='新深度注入';
    assert.equal(await revision,await loreRevision(b));
    assert.equal(await loreRevision({}),undefined);
    assert.equal(await loreRevision({...b,characterLore:[]}),undefined);
});
