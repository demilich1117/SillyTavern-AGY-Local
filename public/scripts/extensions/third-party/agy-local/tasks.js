// Only explicit ST connection fields select a task. Never infer it from a prompt, model or "quiet".
export const kinds = Object.freeze({
    table: {label:'填表', preferred:'gemini-helium-low'},
    theater: {label:'小剧场', preferred:'gemini-4-hydrogen-medium'},
    summary: {label:'总结', preferred:'gemini-helium-medium'},
    other: {label:'其他', preferred:'gemini-4-hydrogen-low'},
});
export const taskUrl = task => 'agy-local://aux/' + task;
const endpoint = '/api/backends/chat-completions/';
const check = (valid, message) => { if (!valid) throw new Error(message); };
const tokens = n => Number.isSafeInteger(n) && n>=0 ? n : undefined;

export function taskOf(body) {
    const urls=[body?.custom_url,body?.reverse_proxy].filter(s=>typeof s==='string' && s.trim())
        .map(s=>s.trim().replace(/\/+$/,''));
    const aux=urls.filter(url=>/^agy-local:\/\/aux(?:[/?#]|$)/i.test(url));
    if (!aux.length) return null;
    const kind=Object.keys(kinds).find(key=>taskUrl(key)===aux[0]);
    if (!kind || aux.some(url=>url!==aux[0]) || body.__agyLocal || body.__agyLocalCancelled) return 'invalid';
    // A proxy may still be present in old ST presets. Only use the active provider's URL.
    if (body.chat_completion_source==='custom' && body.custom_url?.trim?.().replace(/\/+$/,'')===aux[0]) return kind;
    if (body.chat_completion_source==='openai' && body.reverse_proxy?.trim?.().replace(/\/+$/,'')===aux[0]) return kind;
    return 'invalid';
}

function normalize(messages) {
    if (typeof messages==='string') messages=[{role:'user',content:messages}];
    check(Array.isArray(messages) && messages.length && messages.length<=8192,'辅助任务缺少有效文字消息。');
    return messages.map(row=>{
        check(row && ['user','assistant','system'].includes(row.role) && !row.tool_calls && !row.function_call && !row.tool_call_id,
            '辅助任务只接收文字，不支持工具调用或工具历史。');
        let content=row.content;
        if (Array.isArray(content) && content.every(x=>x?.type==='text' && typeof x.text==='string')) {
            content=content.map(x=>x.text).join('\n');
        }
        check(typeof content==='string','辅助任务目前只支持纯文字。');
        return {role:row.role,content,...(typeof row.name==='string' && row.name ? {name:row.name} : {})};
    });
}

export function createTasks({context, execute, changed=()=>{}}) {
    const live=new Map(), recent=[];
    const binding=()=>{
        const ctx=context();
        return JSON.stringify([ctx.getCurrentChatId?.(),ctx.groupId,ctx.groupId==null?ctx.characterId:null]);
    };
    const snapshot=()=>({
        jobs:Array.from(live.values(),({job})=>({...job})),
        recent:recent.map(row=>({...row})),
    });
    const refresh=()=>{try { changed(snapshot()); } catch { /* Statistics never gate the caller. */ }};
    function route(task) {
        check(typeof task==='string' && Object.hasOwn(kinds,task),'未知辅助任务，请检查档案地址。');
        const entry=context().extensionSettings.agy_local?.aux?.[task];
        check(entry?.enabled===true,'请先在 AGY 辅助模型中启用「'+kinds[task].label+'」。');
        check(typeof entry.model==='string' && entry.model && entry.model===entry.model.trim() &&
            entry.model.length<=200 && !/[\u0000-\u001f\u007f]/.test(entry.model) && entry.model!=='agy-default','请明确选择辅助模型。');
        return {chat_completion_source:'custom',custom_url:taskUrl(task),model:entry.model};
    }
    async function run(task, input, {signal}={}) {
        const {model}=route(task);
        signal?.throwIfAborted();
        const messages=normalize(input);
        const before=binding();
        const turn=crypto.randomUUID();
        const ctrl=new AbortController();
        const abort=()=>ctrl.abort();
        const job={turn,task,model,state:'等待中',start:Date.now()};
        check(live.size<6,'辅助队列已满，请等待任务完成。');
        signal?.addEventListener('abort',abort,{once:true});
        live.set(turn,{job,ctrl});
        refresh();
        try {
            const result=await execute({turn,task,model,messages},ctrl.signal,part=>{
                if (part.event==='queued') job.state='排队第 '+part.position+' 位';
                if (part.event==='start') job.state='生成中';
                refresh();
            });
            job.tokens=tokens(result.usage?.totalTokens);
            ctrl.signal.throwIfAborted();
            check(before===binding(),'聊天已切换，已丢弃辅助任务结果。');
            job.state='完成';
            return {content:result.answer.content,model,usage:result.usage,turn};
        } catch (err) {
            job.state=ctrl.signal.aborted?'取消':'失败';
            job.tokens??=tokens(err.usage?.totalTokens);
            if (ctrl.signal.aborted) ctrl.signal.throwIfAborted();
            throw err;
        } finally {
            job.elapsed=Date.now()-job.start;
            live.delete(turn);
            recent.unshift(job);
            recent.length=Math.min(recent.length,20);
            signal?.removeEventListener('abort',abort);
            refresh();
        }
    }
    return {
        route,run,snapshot,
        cancel(turn) { live.get(turn)?.ctrl.abort(); },
        cancelAll(task) {
            for (const {job,ctrl} of live.values()) if (!task || task===job.task) ctrl.abort();
        },
        clear() {recent.length=0;refresh();},
    };
}

export async function taskResponse(body, task, isStatus, signal, tasks, getModels) {
    try {
        check(tasks,'AGY 辅助任务尚未就绪，请等待酒馆加载完成。');
        const fields=tasks.route(task);
        if (isStatus) {
            const data=(await getModels(signal)).filter(m=>m.id===fields.model);
            check(data.length,'档案中的辅助模型不可用，请在 AGY 面板重新选择。');
            return Response.json({data});
        }
        check(!body.tools?.length && !body.functions?.length && !body.function_call && !body.tool_choice &&
            !body.json_schema && !body.response_format && !body.responseSchema && !body.responseMimeType &&
            !body.enable_web_search && !body.request_images && !(body.n>1) && !body.__blueprint_tool_input,
            '辅助任务只支持单条文字回复，请关闭工具、强制结构化输出、联网和图片选项。');
        const {content,usage,model,turn}=await tasks.run(task,body.messages,{signal});
        const data={id:'agy-'+turn,model};
        if (usage) data.usage={prompt_tokens:usage.inputTokens,completion_tokens:usage.outputTokens,total_tokens:usage.totalTokens};
        const reply={role:'assistant',content};
        const result={...data,choices:[{index:0,[body.stream?'delta':'message']:reply,finish_reason:'stop'}]};
        if (!body.stream) return Response.json(result);
        return new Response('data: '+JSON.stringify(result)+'\n\ndata: [DONE]\n\n',
            {headers:{'Content-Type':'text/event-stream; charset=utf-8'}});
    } catch (error) {
        if (error.name==='AbortError' || signal?.aborted) throw error;
        const message=error instanceof TypeError?'辅助任务连接失败，请检查本机插件。':error.message;
        return Response.json({error:{message}},{status:error.status || 422});
    }
}

// Some extensions (including KOK) wrap fetch during APP_READY. Explicit auxiliary
// profiles are plain-text tasks and must be routed before main-chat tools run.
export function wrapTasks(next,origin,respond) {
    return async (resource,init)=>{
        const pass=()=>next(resource,init);
        const req=resource instanceof Request?resource:null;
        if ((init?.method??req?.method)?.toUpperCase()!=='POST') return pass();
        let body,url;
        try {
            url=new URL(req?.url??resource,origin);
            if (url.origin!==origin || ![endpoint+'generate',endpoint+'status'].includes(url.pathname)) return pass();
            const raw=init?.body??await req?.clone().text();
            if (typeof raw!=='string' || !raw.includes('agy-local:')) return pass();
            body=JSON.parse(raw);
        } catch {return pass();}
        const kind=taskOf(body);
        return kind?respond(body,kind,url.pathname===endpoint+'status',init?.signal??req?.signal):pass();
    };
}
