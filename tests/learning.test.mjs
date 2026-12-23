import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { openLearning } from '../plugins/agy-local/learning.mjs';
import { Conversation } from '../plugins/agy-local/conversation.mjs';
import { remember } from '../plugins/agy-local/fixed.mjs';
import { renderedHistory, savedReply } from '../public/scripts/extensions/third-party/agy-local/history.js';
import { fixedHints } from '../public/scripts/extensions/third-party/agy-local/fixed.js';

function fixture(t) {
    const temp=fs.realpathSync.native(tmpdir());
    const root=fs.mkdtempSync(join(temp,'agy-learning-'));
    t.after(()=>{
        assert.equal(dirname(root),temp);
        assert.equal(fs.realpathSync.native(root),root);
        fs.rmSync(root,{recursive:true,force:true});
    });
    const dir=join(root,'agy-local');
    return {root,dir,file:join(dir,'learning.json')};
}

const rule='不同角色的说话方式要有区别。'.repeat(60);
async function instance(t,root) {
    const store=await openLearning(root);
    let receipt, prompt, n=0, calls=0;
    const c=new Conversation({
        async open(){return {id:randomUUID()};},async close(){},
        async send(_,text){
            calls++;
            prompt=text;
            return {text:'回复'+n,stopReason:'end_turn'};
        },
    },undefined,undefined,store);
    t.after(()=>c.reset());
    const chat=[{is_user:false,mes:'开场'}],scope=randomUUID();
    const prompts=[{identifier:'chatHistory',marker:true},{identifier:'rules',role:'system',content:rule}];
    const ctx={chat,characterId:0,characters:[{avatar:'private-card.png',data:{name:'秘密角色'}}],
        chatCompletionSettings:{preset_settings_openai:'私人预设',prompts}};
    async function run({tail=rule,mode='normal',enable=true}={}) {
        const turn=randomUUID();
        chat.push({is_user:true,mes:'私人输入'+(++n)});
        const messages=[...chat.map(m=>({role:m.is_user?'user':'assistant',content:m.mes})),
            {role:'system',content:'每轮变化'+n+'\n'+tail}];
        const collection=messages.map((m,i)=>({...m,identifier:i===messages.length-1?'rules':'chatHistory-'+i}));
        const manager={messages:{collection},getPromptOrderForCharacter:()=>prompts};
        const req={type:mode,settings:{reuseMode:'dynamic',fixedReuse:enable},messages};
        const prepared=await renderedHistory(ctx,req,manager,receipt);
        const hint=prepared.historyHint;
        hint.long.fixed=await fixedHints(ctx,req,manager,hint);
        let start,done;
        await c.run({...req,...prepared,turn,scope,actor:'秘密角色',model:'本地模拟'},new AbortController().signal,
            p=>{if(p.event==='start')start=p; if(p.event==='done')done=p;});
        chat.push({is_user:false,mes:'回复'+n});
        receipt=savedReply(chat,turn);
        return {start,done,prompt};
    }
    return {store,c,run,calls:()=>calls};
}

test('已确认的学习记录可以跨进程读取，重启先发完整原文，保留此前的稳定性判断',async t=>{
    const {root,file,dir}=fixture(t);
    const original=await instance(t,root);
    assert.deepEqual(original.c.learningStatus(),{count:0,available:true});
    const first=await original.run();
    assert.deepEqual(first.done.metrics.learning,{count:1,available:true});
    await original.run({tail:'本轮条目缺失'});
    const saved=fs.readFileSync(file,'utf8');
    assert.doesNotMatch(saved,/私人|秘密|角色|private|本轮|回复|提示|开场|对话/);
    assert.deepEqual(fs.readdirSync(dir),['learning.json']);
    assert.deepEqual(JSON.parse(saved).profiles[0][1][0].slice(2),[0,true]);
    const module=new URL('../plugins/agy-local/learning.mjs',import.meta.url).href;
    const child=spawnSync(process.execPath,['--input-type=module','-e',
        "import {openLearning} from "+JSON.stringify(module)+";"+
        "const s=await openLearning(process.argv[1]);"+
        "const item=[...s.profiles.values()][0].get(1);"+
        "console.log(JSON.stringify([s.available,s.profiles.size,item.run,item.unstable]))",root],
        {encoding:'utf8',windowsHide:true,timeout:15000});
    assert.equal(child.status,0,child.stderr);
    assert.deepEqual(JSON.parse(child.stdout),[true,1,0,true]);
    await original.c.reset();
    assert.equal(fs.readFileSync(file,'utf8'),saved);
    const restarted=await instance(t,root);
    const cold=await restarted.run();
    assert.equal(cold.start.reuse,false);
    assert.ok(cold.prompt.includes(rule));
    assert.match(cold.start.metrics.diagnostic,/已匹配本地学习记录/);
    const warm=await restarted.run();
    assert.equal(warm.start.reuse,true);
    assert.ok(warm.prompt.includes(rule));
    assert.match(warm.done.metrics.diagnostic,/继续观察/);
    assert.match((await restarted.run()).prompt,/F1 本轮在此引用全文/);
    assert.equal(restarted.calls(),3);
    const before=restarted.c.session.id;
    assert.deepEqual(await restarted.c.forget(),{ok:true,count:0,available:true});
    assert.equal(restarted.c.session.id,before);
    assert.equal((await openLearning(root)).profiles.size,0);
    assert.ok((await restarted.run()).prompt.includes(rule));
});

test('关闭固定复用、失败和重生成不更新学习记录，忙碌时不允许清空',async t=>{
    const {root,file}=fixture(t);
    const {c,run}=await instance(t,root);
    const empty=fs.readFileSync(file,'utf8');
    await run({enable:false});
    await run({mode:'regenerate'});
    await c.exclusive(async()=>assert.rejects(c.forget(),{status:409}));
    c.driver.send=async()=>{throw Error('模拟断线');};
    await assert.rejects(run(),/模拟断线/);
    assert.equal(fs.readFileSync(file,'utf8'),empty);
    assert.equal(c.profiles.size,0);
});

const fingerprint=n=>n.toString(16).padStart(64,'0');
const item=n=>new Map([[2,{key:fingerprint(n),run:3,unstable:false,extra:'禁止写入正文'}]]);

test('保留最近十六组的顺序，不保存额外字段，记录未变化时不重写文件，文件缺失会重建',async t=>{
    const {root,file}=fixture(t);
    const store=await openLearning(root);
    for(let i=1;i<=18;i++)remember(store.profiles,fingerprint(i),item(i));
    remember(store.profiles,fingerprint(3),item(3));
    await store.save();
    const prior=fs.statSync(file);
    await store.save();
    assert.equal(fs.statSync(file).ino,prior.ino);
    assert.doesNotMatch(fs.readFileSync(file,'utf8'),/extra|正文/);
    const restored=await openLearning(root);
    assert.equal(restored.profiles.size,16);
    assert.deepEqual([...restored.profiles.keys()],[...store.profiles.keys()]);
    fs.unlinkSync(file);
    await restored.save();
    assert.equal((await openLearning(root)).profiles.size,16);
});

test('损坏、过大、未来版本或不合法的文件不覆盖，聊天照常进行，主动清空后恢复',async t=>{
    const {root,dir,file}=fixture(t);
    fs.mkdirSync(dir);
    const id=fingerprint(1),row=[1,id,1,false];
    for (const text of ['invalid',' '.repeat(128*1024+1),'{"version":2,"profiles":[]}',
        ...[['plaintext',[row]],[id,[[1,'secret',1,false]]],[id,[[1,id,-1,true]]],
            [id,[row,row]],[id,Array(49).fill(row)]].map(e=>JSON.stringify({version:1,profiles:[e]}))]) {
        fs.writeFileSync(file,text);
        const {c,run}=await instance(t,root);
        assert.deepEqual(c.learningStatus(),{count:0,available:false});
        const turn=await run();
        assert.deepEqual(turn.done.metrics.learning,{count:1,available:false});
        assert.equal(fs.readFileSync(file,'utf8'),text);
        assert.equal((await c.forget()).available,true);
        assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{version:1,profiles:[]});
    }
});

test('磁盘文件被占用或替换时不破坏已有数据，写入失败不丢回复，解除占用后能保存',async t=>{
    const {root,file}=fixture(t);
    const {c,run}=await instance(t,root);
    const initial=fs.readFileSync(file,'utf8');
    fs.writeFileSync(file,'外部更新');
    assert.equal((await run()).done.metrics.learning.available,false);
    assert.equal(fs.readFileSync(file,'utf8'),'外部更新');
    fs.writeFileSync(file,initial);
    const link=join(root,'other.json');
    let linked=true;
    try { fs.linkSync(file,link); }
    catch (err) {
        // A restricted host may disallow hard links. Exercise the same
        // refusal and recovery paths with a directory at the record path.
        if (!['EPERM','ENOSYS','ENOTSUP'].includes(err.code)) throw err;
        linked=false;
        fs.renameSync(file,link);
        fs.mkdirSync(file);
    }
    assert.equal((await run()).done.metrics.learning.available,false);
    await assert.rejects(c.forget(),{status:500});
    assert.equal(c.profiles.size,1);
    assert.equal(fs.readFileSync(link,'utf8'),initial);
    if (linked) fs.unlinkSync(link);
    else {
        fs.rmdirSync(file);
        fs.renameSync(link,file);
    }
    assert.equal((await run()).done.metrics.learning.available,true);
    assert.equal((await openLearning(root)).profiles.size,1);
});
