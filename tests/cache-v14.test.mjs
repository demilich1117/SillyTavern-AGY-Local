import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Conversation } from '../plugins/agy-local/conversation.mjs';
import { preferences } from '../plugins/agy-local/capacity.mjs';
import { historyBounds, historyRevision, longHistory, savedReply } from '../public/scripts/extensions/third-party/agy-local/history.js';
import { inspectRequest, findPlayerInput, prepare, loadObfuscator, loadHost, skipHost, skipKok } from './fixtures/integrations.mjs';

const system=content=>({role:'system',content});
const actor='云舟',player='小星';
const original='今晚想看看海边的星星';
const prefix='固定设定'+'文'.repeat(40000);

const host=await loadHost();
const skip=skipHost || skipKok;

test('1.4 默认 48 轮、30 分钟，保留显式旧设置',()=>{
    assert.deepEqual(preferences(),{maxRounds:48,idleMinutes:30,overflow:'stop',trimSpaces:false});
    assert.deepEqual(preferences({maxRounds:24,idleMinutes:15}),
        {maxRounds:24,idleMinutes:15,overflow:'stop',trimSpaces:false});
});

function preset() {
    return {
        prompts:[
            {identifier:'main',role:'system',content:'主要设定'},
            {identifier:'unused',content:'未启用'},
            {identifier:'tail',role:'system',content:'尾注 {{time}}'},
        ],
        prompt_order:[{character_id:7,order:[{identifier:'main',enabled:true},
            {identifier:'unused',enabled:false},{identifier:'tail',enabled:true}]}],
    };
}
test('只跟踪当前启用的预设模板及顺序，摘要不包含玩家或预设原文',async()=>{
    const settings=preset();
    settings.prompt_order.push({character_id:8,order:[{identifier:'unused',enabled:true}]});
    const ctx={chatCompletionSettings:settings,extensionSettings:{keep_on_keeping_on:{obfuscation:'base64'}}};
    const manager={activeCharacter:{id:7},getPromptOrderForCharacter(character) {
        return settings.prompt_order.find(list=>list.character_id===character.id).order;
    }};
    const read=()=>historyRevision(ctx,[{role:'user',content:original}],{end:1},manager);
    const first=await read();
    assert.match(first.playerHash,/^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(first),/今晚|主要设定|尾注/);
    settings.prompts[0].name='面板展示名';
    settings.prompts[1].content='另一个角色的设定';
    settings.prompts.reverse();
    assert.deepEqual(await read(),first);
    settings.prompts[0].content='新尾注 {{time}}';
    const second=await read();
    assert.notEqual(second.presetRevision,first.presetRevision);
    settings.prompt_order[0].order.reverse();
    assert.notEqual((await read()).presetRevision,second.presetRevision);
});

function fixture(t,{obfuscation='mars',names=0,tools=true,kokMode='native',processing='strict',reuseMode}={}) {
    const sent=[],scope=randomUUID();
    let receipt;
    const settings={...preset(),names_behavior:names};
    const chat=[{name:actor,is_user:false,mes:'开场白'}];
    const mode={obfuscation,input:tools,output:tools,strictOutput:tools};
    const conversation=new Conversation({
        async open(){return {id:randomUUID()};},
        async close(){},
        async send(id,prompt,{material}){
            const content='回信'+(sent.length+1);
            sent.push({prompt,material});
            if (!tools) return {text:content,stopReason:'end_turn'};
            if (kokMode==='native') return {text:'',read:true,receipt:{content},stopReason:'end_turn'};
            return {text:'[[KOK_EMIT_1]]\n'+JSON.stringify({content}),stopReason:'end_turn'};
        },
    },undefined,host);
    t.after(()=>conversation.reset());
    async function run({model='demo',setup=prefix,inject,changeHint}={}) {
        chat.push({name:player,is_user:true,mes:original+(sent.length+1)});
        const history=chat.map(({name,is_user,mes})=>({
            role:is_user?'user':'assistant',content:names===2?name+': '+mes:mes,
            ...(names===1?{name:name.replace(/[^a-zA-Z0-9_]/g,'_')}:{})
        }));
        if (inject) history.splice(1,0,system(inject));
        const tail=[system('动态尾注'+sent.length),{role:'assistant',content:'预填'},system('本轮指令')];
        const messages=[system(setup),...history,...tail];
        const collection=messages.map((row,i)=>({...row,
            identifier:i && i<=history.length?'chatHistory-'+i:'preset-'+i}));
        const hint=historyBounds({collection},messages,chat);
        assert.ok(hint);
        const ctx={chat,chatCompletionSettings:settings,extensionSettings:{keep_on_keeping_on:mode}};
        const historyHint=reuseMode ? await longHistory(ctx,messages,'normal',reuseMode,null,receipt,hint)
            : {...hint,...await historyRevision(ctx,messages,hint)};
        changeHint?.(historyHint);
        const request={messages,type:'normal',chat_completion_source:'custom',custom_url:'agy-local://acp/v1',
            model,char_name:actor,user_name:player,custom_prompt_post_processing:processing,__agyPlayerIndex:hint.end-1};
        const inspection=inspectRequest(request,mode);
        inspection.player=findPlayerInput(request,chat);
        inspection.hasChat=true;
        const obfuscator=await loadObfuscator(obfuscation);
        const plan=prepare(request,{...mode,inspection,obfuscator});
        assert.ok(plan.request,plan.reason);
        const frames=[],turn=randomUUID();
        await conversation.run({...plan.request,historyHint,scope,turn,kokMode,settings:{reuseMode},
            actor,player,processing:plan.request.custom_prompt_post_processing},new AbortController().signal,
        frame=>frames.push(frame));
        chat.push({is_user:false,name:actor,mes:'回信'+sent.length});
        if (reuseMode) receipt=savedReply(chat,turn);
        return frames[0];
    }
    return {run,chat,sent,settings,conversation};
}

test('长线与 KOK 姓名字段、双工具及输入混淆共同启用时不重复提交玩家原文',{skip},async t=>{
    for (const obfuscation of ['base64',false]) for (const kokMode of ['native','text']) {
        const {run,sent,chat}=fixture(t,{names:1,obfuscation,kokMode,reuseMode:'dynamic'});
        await run();
        const next=await run();
        assert.equal(next.reuse,true,next.metrics.diagnostic);
        assert.doesNotMatch(sent[1].prompt,/开场白|固定设定|回信1/);
        if (obfuscation) assert.ok(!JSON.stringify(sent).includes(original));
        chat.at(-2).mes+='更正';
        assert.equal((await run()).reuse,false);
    }
});

for (const obfuscation of ['mars','pinyin','base64']) {
    test('混淆 '+obfuscation+' · 仅在比较时核对原文指纹，连续三轮只提交新输入和动态尾注',{skip},async t=>{
        for (const options of [{},{kokMode:'text'},{tools:false}]) {
            const {run,sent,conversation}=fixture(t,{obfuscation,...options});
            for (let i=0;i<3;i++) {
                const start=await run();
                assert.equal(start.v,'1.6.2');
                assert.equal(start.reuse,i>0);
                assert.equal(start.metrics.round,i+1);
                assert.ok(start.metrics.fullBytes>120000);
                assert.ok(sent[i].prompt.includes('动态尾注'+i));
                assert.ok(!JSON.stringify(sent[i]).includes(original));
                assert.ok(!JSON.stringify(conversation.session).includes(original));
                if (!i) continue;
                assert.ok(start.metrics.sentBytes<3000);
                assert.doesNotMatch(sent[i].prompt,/固定设定|开场白|回信/);
                assert.ok(!sent[i].prompt.includes('动态尾注'+(i-1)));
            }
        }
    });
}
test('姓名字段和姓名前缀均按酒馆的实际规则比较，改稿仍重建',{skip},async t=>{
    for (const names of [1,2]) for(const processing of ['strict','']) {
        const {run,chat}=fixture(t,{names,processing});
        await run();
        assert.equal((await run()).reuse,true);
        chat.at(-1).mes='修改的回信';
        assert.equal((await run()).reuse,false);
    }
});
test('混淆输入的原文改动、缺失指纹及合并进同一行的设定变化都须重建',{skip},async t=>{
    for (const change of ['player','missing','inject','previous']) {
        const {run,chat}=fixture(t);
        await run({inject:'旧注入',changeHint:hint=>{if(change==='missing') delete hint.playerHash;}});
        if (change==='player') chat.at(-2).mes+='改字';
        if (change==='previous') chat[0].mes+='改字';
        const next=await run({inject:change==='inject'?'新注入':'旧注入'});
        assert.equal(next.reuse,false,change);
    }
});
test('有效模板、模型或真实前缀变更必须重建，编辑无关预设不影响复用',{skip},async t=>{
    const {run,settings}=fixture(t);
    await run();
    settings.prompts[1].content='改动未激活条目';
    assert.equal((await run()).reuse,true);
    settings.prompts[2].content='编辑已启用尾部预设';
    assert.match((await run()).metrics.reason,/预设/);
    assert.match((await run({model:'another'})).metrics.reason,/模型/);
    assert.match((await run({model:'another',setup:'改动真实前置设定'})).metrics.reason,/设定/);
});
