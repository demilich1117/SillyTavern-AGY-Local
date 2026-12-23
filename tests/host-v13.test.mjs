import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadHost, skipHost, skipKok, prepare, inspectRequest, findPlayerInput, unwrapResponse } from './fixtures/integrations.mjs';
import { Conversation } from '../plugins/agy-local/conversation.mjs';

const processMessages = await loadHost();
const msg = (role,content) => ({role,content});
const tail = [msg('system','首条尾注'), msg('assistant','助手预填'), msg('system','末条尾注')];

for (const [name,kokMode,options] of [
    ['无 KOK','native',{}],
    ['原生双工具','native',{input:true,output:true,strictOutput:true}],
    ['文字兼容仅输出','text',{output:true,strictOutput:true}],
]) {
    const skip = skipHost || (options.output ? skipKok : false);
    test('酒馆 strict · ' + name + ' · 保留尾注顺序，正文增量复用，改稿重建', {skip}, async t => {
        const scope = randomUUID();
        const history = [msg('system','固定设定'),msg('assistant','开场正文')];
        const sent = [];
        let opens = 0, active;
        const driver = {
            async open() {
                active = 'acp-' + ++opens;
                return {id:active, models:[], currentModel:'offline'};
            },
            isAlive(id) { return id === active; },
            async close() { active = undefined; },
            async send(id, prompt, {material,onText}) {
                sent.push({id,prompt,material});
                const content = '第' + sent.length + '次回信。\n';
                if (options.input) return {text:'',read:true,receipt:{content},stopReason:'end_turn'};
                const text = options.output ? '[[KOK_EMIT_1]]\n' + JSON.stringify({content}) : content;
                onText?.(text);
                return {text,stopReason:'end_turn'};
            },
        };
        const conversation = new Conversation(driver, undefined, processMessages);
        t.after(() => conversation.reset());

        for (let i=1; i<=4; i++) {
            if (i === 4) history[3].content = '用户修订过的第一封回信';
            const input = '来信编号' + i;
            history.push(msg('user',input));
            const end = history.length;
            const original = {
                type:'normal', chat_completion_source:'custom', custom_url:'agy-local://acp/v1',
                model:'agy-default', char_name:'甲', user_name:'乙', custom_prompt_post_processing:'strict',
                messages:structuredClone([...history,...tail]), stream:false, __agyPlayerIndex:end-1,
            };
            // KOK wraps the request after the extension has recorded the original history boundary.
            let plan;
            if (options.output) {
                const inspection = inspectRequest(original,options);
                if (options.input) {
                    const chat = history.slice(1).map(({role,content})=>({is_user:role==='user',mes:content}));
                    inspection.hasChat = true;
                    inspection.player = findPlayerInput(original,chat);
                    assert.equal(inspection.player?.index,end-1);
                }
                plan = prepare(original,{...options,inspection});
                assert.ok(plan.request,plan.reason);
            }
            const request = plan?.request ?? original;
            const frames = [];
            await conversation.run({
                ...request, scope, turn:randomUUID(), kokMode, actor:request.char_name, player:request.user_name,
                processing:request.custom_prompt_post_processing, settings:{trimSpaces:true},
                historyHint:{start:1,end,count:original.messages.length,compactFrom:2},
            },new AbortController().signal,frame=>frames.push(frame));

            const incremental = i === 2 || i === 3;
            assert.equal(frames.find(f=>f.event==='start').reuse,incremental,'第' + i + '轮复用状态');
            assert.equal(sent.length,i);
            const {id,prompt,material} = sent.at(-1);
            assert.equal(id,i===4 ? 'acp-2' : 'acp-1');
            assert.match(prompt,/首条尾注[\s\S]+助手预填[\s\S]+末条尾注/);
            for (const {content} of tail) assert.equal(prompt.split(content).length,2);
            if (incremental) {
                for (const {content} of history.slice(0,-1)) assert.ok(!prompt.includes(content),content);
            } else assert.match(prompt,/固定设定[\s\S]+开场正文/);
            if (i===4) {
                assert.match(prompt,/来信编号1[\s\S]+用户修订过的第一封回信[\s\S]+来信编号3/);
                assert.doesNotMatch(prompt,/第1次回信/);
            }
            if (options.input) {
                assert.equal(material.input,input);
                assert.ok(prompt.includes(material.request_id));
                assert.ok(!prompt.includes(input));
            } else {
                assert.equal(material,undefined);
                assert.ok(prompt.includes(input));
            }
            const {answer} = frames.find(f=>f.event==='done');
            let content = answer.content;
            if (plan) {
                const upstream = Response.json({choices:[{
                    index:0,finish_reason:'tool_calls',message:{role:'assistant',...answer},
                }]});
                const {response} = await unwrapResponse(upstream,plan);
                content = (await response.json()).choices[0].message.content;
            }
            // ST trims the saved reply and never writes the preset tail to chat.
            assert.equal(content.trim(),'第' + i + '次回信。');
            history.push(msg('assistant',content.trim()));
        }
        assert.equal(opens,2);
    });
}
