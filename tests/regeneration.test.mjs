import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Conversation } from '../plugins/agy-local/conversation.mjs';
import { historyBounds, historyRevision } from '../public/scripts/extensions/third-party/agy-local/history.js';
import { loadHost, skipHost, skipKok, inspectRequest, findPlayerInput, prepare, loadObfuscator } from './fixtures/integrations.mjs';

const host = await loadHost();
const message = (role,content) => ({role,content});
const prior = [message('assistant','开场'),message('user','第一封信')];
const actor = '云舟', player = '小星';

function requestLayout(rows, type, tail) {
    const messages = [message('system','固定设定'),...rows,
        message('system',tail),message('assistant','助手预填'),message('system','尾部指令')];
    const collection = messages.map((m,i)=>({...m,identifier:i>0 && i<=rows.length?'chatHistory-'+i:'preset-'+i}));
    const chat = rows.map(({role,content})=>({is_user:role==='user',name:role==='user'?player:actor,mes:content}));
    // ST drops the old answer from the request but keeps it in chat during a swipe.
    if (type==='swipe') chat.push({is_user:false,name:actor,mes:'旧候选'});
    return {root:{collection},messages,chat};
}

test('滑动仅跳过末尾一个旧候选，普通发送不跳过，玩家内容必须匹配',()=>{
    const {root,messages,chat}=requestLayout(prior,'swipe','本轮注记');
    assert.equal(historyBounds(root,messages,chat,'swipe')?.end,3);
    assert.equal(historyBounds(root,messages,chat,'normal'),undefined);
    assert.equal(historyBounds(root,messages,[...chat,chat.at(-1)],'swipe'),undefined);
    chat[1].mes='已改写';
    assert.equal(historyBounds(root,messages,chat,'swipe'),undefined);
});

function fixture(t, kokMode, processing) {
    const scope = randomUUID(), sent = [];
    const conversation = new Conversation({
        async open() { return {id:randomUUID()}; },
        async close() {},
        async send(id,prompt,{material}) {
            sent.push({id,prompt,material});
            const content='新回复'+sent.length;
            if (kokMode==='native') return {text:'',read:true,receipt:{content},stopReason:'end_turn'};
            const text=kokMode==='text'?'[[KOK_EMIT_1]]\n'+JSON.stringify({content}):content;
            return {text,stopReason:'end_turn'};
        },
    },undefined,processing ? host : undefined);
    t.after(()=>conversation.reset());
    async function run(type,rows) {
        const {root,messages,chat}=requestLayout(rows,type,'动态尾注'+(sent.length+1));
        const hint=historyBounds(root,messages,chat,type);
        assert.ok(hint);
        const mode=kokMode ? {input:true,output:true,strictOutput:true,obfuscation:'base64'} : {};
        const ctx={extensionSettings:{keep_on_keeping_on:mode}};
        const historyHint={...hint,...await historyRevision(ctx,messages,hint)};
        let request={type,messages,model:'offline',char_name:actor,user_name:player,
            chat_completion_source:'custom',custom_url:'agy-local://acp/v1',
            custom_prompt_post_processing:processing,__agyPlayerIndex:hint.end-1};
        if (kokMode) {
            const inspection=inspectRequest(request,mode);
            inspection.player=findPlayerInput(request,chat);
            inspection.hasChat=true;
            assert.equal(inspection.player?.index,hint.end-1);
            const plan=prepare(request,{...mode,inspection,obfuscator:await loadObfuscator(mode.obfuscation)});
            assert.ok(plan.request,plan.reason);
            request=plan.request;
        }
        const frames=[];
        await conversation.run({...request,historyHint,actor,player,scope,kokMode,turn:randomUUID(),
            processing:request.custom_prompt_post_processing},new AbortController().signal,p=>frames.push(p));
        return frames[0];
    }
    return {run,sent};
}

for (const [type,label] of [['regenerate','重生成'],['swipe','滑动候选']]) {
    for (const [name,processing,kokMode] of [['普通',''],['strict','strict'],
        ['strict + KOK 原生混淆','strict','native'],['strict + KOK 文字混淆','strict','text']]) {
        const skip=(processing && skipHost) || (kokMode && skipKok) || false;
        test(label+' · '+name+' · 本轮全量，后续只提交新输入与新尾注',{skip},async t=>{
            const {run,sent}=fixture(t,kokMode,processing);
            await run('normal',prior);
            const replacement=await run(type,prior);
            assert.equal(replacement.reuse,false);
            assert.equal(replacement.metrics.reason,label);
            assert.equal(replacement.metrics.round,1);
            assert.notEqual(sent[0].id,sent[1].id);
            assert.match(sent[1].prompt,/固定设定[\s\S]+动态尾注2[\s\S]+助手预填[\s\S]+尾部指令/);
            assert.doesNotMatch(sent[1].prompt,/旧候选|新回复1/);
            const next=await run('normal',[...prior,message('assistant','新回复2'),message('user','第二封信')]);
            assert.equal(next.reuse,true,next.metrics.reason);
            assert.equal(next.metrics.round,2);
            assert.equal(sent[2].id,sent[1].id);
            assert.match(sent[2].prompt,/动态尾注3[\s\S]+助手预填[\s\S]+尾部指令/);
            assert.doesNotMatch(sent[2].prompt,/固定设定|开场|第一封信|新回复|动态尾注2/);
            if (kokMode) {
                assert.doesNotMatch(JSON.stringify(sent),/第一封信|第二封信/);
                const payload=sent[2].material?.input ?? sent[2].prompt;
                assert.ok(payload.includes(Buffer.from('第二封信').toString('base64')));
                assert.ok(!payload.includes(Buffer.from('第一封信').toString('base64')));
            } else assert.match(sent[2].prompt,/第二封信/);
        });
    }
    test(label+' · 选回其他候选时仍全量发送',async t=>{
        const {run,sent}=fixture(t);
        await run(type,prior);
        const next=await run('normal',[...prior,message('assistant','旧候选'),message('user','第二封信')]);
        assert.equal(next.reuse,false);
        assert.match(sent[1].prompt,/固定设定[\s\S]+旧候选[\s\S]+第二封信/);
    });
}
