import { taskOf, taskResponse } from './tasks.js';

export const address = 'agy-local://acp/v1';
export const types = new Set(['normal', 'regenerate', 'swipe', 'continue', 'impersonate']);
export const isLocal = body => body?.chat_completion_source === 'custom' &&
    typeof body.custom_url === 'string' && body.custom_url.trim().replace(/\/+$/, '') === address;
export const endpoint = '/api/plugins/agy-local/';
const base = '/api/backends/chat-completions/';
const failure = (message, status = 422) => Response.json({error:{message}}, {status});
const encoder = new TextEncoder();
const chunk = value => 'data: ' + JSON.stringify(value) + '\n\n';
const done = 'data: [DONE]\n\n';
const sse = body => new Response(body, {headers:{'Content-Type':'text/event-stream; charset=utf-8'}});
const modelIds = models => [{id:'agy-default', name:'AGY 默认模型'}, ...models.filter(m => m.id !== 'agy-default')];

async function* frames(body) {
    const reader = body.pipeThrough(new TextDecoderStream('utf-8',{fatal:true})).getReader();
    let pending = '';
    try {
        while (true) {
            const {done, value} = await reader.read();
            if (done) break;
            pending += value;
            let i;
            while ((i = pending.indexOf('\n')) !== -1) {
                const line = pending.slice(0,i);
                pending = pending.slice(i+1);
                if (line) yield JSON.parse(line);
            }
        }
        if (pending) throw new Error('数据不完整');
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

// The panel may retain statistics. Never pass it prompt text, tools or answers.
function observeTurn(observe, {turn, model, type, stream, kokMode}, ctrl, signal) {
    const abort = () => ctrl.abort();
    let finished = false;
    function report(part) {
        if (finished) return;
        if (part.event === 'done' || part.event === 'error') {
            finished = true;
            signal?.removeEventListener('abort', abort);
        }
        if (!observe) return;
        const stats = {};
        for (const key of ['event','v','model','reuse','buffered','native','input','output','read','submitted',
            'blocked','cancelled','error','metrics','usage']) {
            if (part[key] !== undefined) stats[key] = part[key];
        }
        try { observe(structuredClone(stats), {turn, model, type, stream, kokMode})?.catch?.(() => {}); }
        catch { /* A panel failure must not affect generation. */ }
    }
    signal?.addEventListener('abort', abort, {once:true});
    ctrl.signal.addEventListener('abort', () => report({event:'error',error:'已停止，未重试。',cancelled:true}), {once:true});
    return report;
}

async function convert(response, request, notify, ctrl, report) {
    const {signal} = ctrl;
    const stream = Boolean(request.stream);
    const incoming = frames(response.body);
    const fail = (sink, detail) => {
        const error = typeof detail?.error === 'string' ? detail.error : 'AGY 响应中断，未自动重试。';
        report({event:'error',error,metrics:detail?.metrics,usage:detail?.usage});
        notify(error);
        // ST 1.19.1 treats an SSE error followed by EOF as a successful finish.
        // Reject reader.read() on a live stream. Buffered replies still have HTTP status.
        if (sink) sink.error(new Error(error));
        else return failure(error, 502);
    };
    let start;
    try {
        start = (await incoming.next()).value;
        signal.throwIfAborted();
        if (start?.event !== 'start' || typeof start.buffered !== 'boolean' ||
            (!start.buffered && (!stream || start.native || start.output))) {
            await incoming.return();
            return fail(null, start?.event === 'error' ? start : undefined);
        }
        // Never count an older server's text conversion as a native tool call.
        if ((start.input || start.output) && (request.kokMode === 'native') !== (start.native === true)) {
            await incoming.return();
            return fail(null, {error:'KOK 调用方式不一致，请同步更新 AGY 前后端并重启酒馆。'});
        }
    } catch {
        signal.throwIfAborted();
        return fail();
    }
    report(start);
    notify([start.reuse ? '增量' : '新会话', start.native === true && '原生白名单',
        start.input && 'KOK 输入', start.output && 'KOK 交付',
        start.buffered ? '整段校验中' : '接收中'].filter(Boolean).join(' · '));
    const pump = async sink => {
        let visible = false;
        try {
            for await (const part of incoming) {
                signal.throwIfAborted();
                if (part.event === 'error') return fail(sink,part);
                const data = {id:'agy-' + request.turn, model:start.model || request.model};
                if (part.event === 'text' && sink && typeof part.delta === 'string') {
                    if (!part.delta) continue;
                    if (!visible) report(part);
                    visible = true;
                    sink.enqueue(encoder.encode(chunk({...data,choices:[{index:0,delta:{content:part.delta},finish_reason:null}]})));
                    continue;
                }
                if (part.event !== 'done') throw new Error();
                const msg = part.answer;
                if (start.buffered ? (!msg || !(msg.content || msg.tool_calls)) : !visible || msg != null) throw new Error();
                const calls = msg?.tool_calls;
                if (calls && (!start.output || calls.length !== 1 || calls[0]?.function?.name !== 'kok_emit_answer')) throw new Error();
                const native = start.native === true;
                if (native && ((part.read === true) !== Boolean(start.input) ||
                    (part.submitted === true) !== Boolean(calls))) throw new Error();
                const finish_reason = calls ? 'tool_calls' : 'stop';
                const usage = part.usage;
                if (usage) data.usage = {prompt_tokens:usage.inputTokens, completion_tokens:usage.outputTokens, total_tokens:usage.totalTokens};
                const count = usage?.totalTokens;
                report(part);
                notify([start.model, start.reuse ? '增量' : '新会话', native && '原生白名单',
                    native && part.read === true && '已读取本轮输入',
                    native && start.output && (part.submitted === true ? '已提交回复' : '直接返回正文'),
                    part.blocked ? '未完成，已交 KOK 检查'
                    : start.output ? '已交 KOK 校验' : '已返回', count && count + ' tokens'].filter(Boolean).join(' · '));
                if (!stream) return Response.json({...data, choices:[{index:0,message:{role:'assistant', ...msg},finish_reason}]});
                const delta = msg ? {role:'assistant', ...msg} : {};
                if (calls) delta.tool_calls = [{...calls[0],index:0}];
                const last = chunk({...data, choices:[{index:0,delta,finish_reason}]}) + done;
                if (!sink) return sse(last);
                sink.enqueue(encoder.encode(last));
                sink.close();
                return;
            }
            signal.throwIfAborted();
            return fail(sink);
        } catch {
            signal.throwIfAborted();
            return fail(sink);
        }
    };
    if (start.buffered) return pump();
    return sse(new ReadableStream({start:pump, cancel() { ctrl.abort(); }}));
}

// This wrapper is registered before APP_READY. KOK's own wrapper remains the
// outer consumer and keeps control over inspection, drafts, errors and final SSE.
export function connect({next, origin, headers, notify, consume, track, observe, getTasks, afterTemplates}) {
    async function post(path, body, signal) {
        const csrf = new Headers(headers()).get('x-csrf-token');
        const response = await next(endpoint + path, {method:'POST', redirect:'error', cache:'no-store',
            headers:{'Content-Type':'application/json', 'X-AGY-Local':'1', ...(csrf ? {'X-CSRF-Token':csrf} : {})},
            body: JSON.stringify(body), signal });
        if (!response.ok) {
            const data = await response.json().catch(()=>null);
            throw Object.assign(new Error(typeof data?.error === 'string' ? data.error : '无法连接本机 AGY 服务端插件，请检查安装和登录。'),
                {status:response.status, metrics:data?.metrics, usage:data?.usage});
        }
        return response;
    }
    async function manage(path, signal) {
        signal?.throwIfAborted();
        const r = await post(path, {}, signal);
        const data = await r.json();
        if (path === 'models') return modelIds(data.models);
        return data;
    }
    async function auxiliary(payload,signal,progress) {
        signal.throwIfAborted();
        const response=await post('aux',payload,signal);
        if (!response.headers.get('content-type')?.includes('application/x-ndjson')) {
            await response.body?.cancel().catch(()=>{});
            throw new Error('请同步更新 AGY 前后端并重启酒馆。');
        }
        let started=false;
        for await (const part of frames(response.body)) {
            signal.throwIfAborted();
            if (part.event==='error') throw Object.assign(new Error(part.error || '辅助任务失败。'),{usage:part.usage});
            if (part.event==='queued' && !started && Number.isSafeInteger(part.position) && part.position>0) progress(part);
            else if (part.event==='start' && !started && part.model===payload.model) {
                started=true;
                progress(part);
            } else if (part.event==='done' && started && (part.model===undefined || part.model===payload.model) &&
                typeof part.answer?.content==='string' && part.answer.content.trim() &&
                !part.answer.tool_calls && !part.answer.function_call && !part.tool_calls && !part.blocked) {
                if (part.usage) part.usage=Object.fromEntries(Object.entries(part.usage).filter(([key,n])=>
                    ['inputTokens','outputTokens','cachedReadTokens','cachedWriteTokens','thoughtTokens','totalTokens'].includes(key)
                    && Number.isSafeInteger(n) && n>=0));
                return part;
            } else throw new Error('辅助任务响应或模型不匹配，未交付结果。');
        }
        throw new Error('辅助任务中断，未自动重试。');
    }
    const respond=(body,task,status,signal)=>taskResponse(body,task,status,signal,getTasks?.(),s=>manage('models',s));
    async function intercept(resource, init) {
        const pass = () => next(resource, init);
        const req = resource instanceof Request ? resource : null;
        if ((init?.method ?? req?.method)?.toUpperCase() !== 'POST') return pass();
        let url, body;
        try {
            url = new URL(req?.url ?? resource, origin);
            if (url.origin !== origin || ![base+'generate',base+'status'].includes(url.pathname)) return pass();
            body = JSON.parse(init?.body ?? await req?.clone().text());
        } catch { return pass(); }
        const task=taskOf(body);
        if (task) return respond(body,task,url.pathname===base+'status',init?.signal??req?.signal);
        let report, ctrl;
        const reject = (msg,status,detail) => {
            report?.({event:'error',error:msg,metrics:detail?.metrics,usage:detail?.usage});
            notify(msg);
            return failure(msg,status);
        };
        if (body?.__agyLocalCancelled === true || (body?.__agyLocal && !isLocal(body))) {
            return reject('本轮连接或模型发生变化，已取消。请确认后重新发送。');
        }
        if (!isLocal(body)) return pass();
        try {
            if (url.pathname === base+'status') {
                const data = await manage('models', init?.signal ?? req?.signal);
                notify('已连接 · ' + (data.length-1) + ' 个模型');
                return Response.json({data});
            }
            const session = consume(body);
            if (!session || !types.has(body.type)) return reject('AGY 未识别到本轮主聊天。角色卡请先发送玩家消息再触发回复，后台任务请用辅助档案。',403);
            if (body.n>1 || body.enable_web_search || body.request_images || body.json_schema || body.response_format ||
                body.responseSchema || body.responseMimeType || body.__blueprint_tool_input) {
                return reject('请选择单条文字回复并关闭搜索、生图、结构化输出和其他工具。');
            }
            // No API keys, proxy credentials, custom headers or arbitrary CLI options.
            const data = { ...session, messages:body.messages, type:body.type, stream:Boolean(body.stream),
                actor:body.char_name, player:body.user_name, groups:body.group_names, processing:body.custom_prompt_post_processing,
                model:body.model?.trim() || 'agy-default', tools:body.tools, tool_choice:body.tool_choice,
                functions:body.functions, function_call:body.function_call };
            ctrl = new AbortController();
            const signal = init?.signal ?? req?.signal;
            signal?.throwIfAborted();
            report = observeTurn(observe, data, ctrl, signal);
            track(ctrl);
            if (data.settings?.reuseMode && afterTemplates) {
                await afterTemplates(data);
                ctrl.signal.throwIfAborted();
            }
            notify('正在准备 AGY 会话…');
            const response = await post('turn', data, ctrl.signal);
            if (!response.headers.get('content-type')?.includes('application/x-ndjson')) {
                await response.body?.cancel().catch(() => {});
                return reject('本机插件响应格式不正确。',502);
            }
            return await convert(response, data, notify, ctrl, report);
        } catch (err) {
            if (ctrl?.signal.aborted || err.name === 'AbortError' || init?.signal?.aborted || req?.signal?.aborted) {
                ctrl?.abort();
                notify('已停止，未重试。'); throw err;
            }
            return reject(err instanceof TypeError ? '本机插件连接中断。' : err.message, err.status || 502, err);
        }
    }
    return {manage, intercept, auxiliary, respond};
}
