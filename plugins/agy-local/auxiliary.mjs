import { setTimeout as delay } from 'node:timers/promises';
import { capacity, sumUsage } from './capacity.mjs';
import { UserError } from './conversation.mjs';

const tasks = new Map([['table','表格处理'],['theater','小剧场'],['summary','总结'],['other','辅助处理']]);
const fields = ['turn','task','model','messages'];
const messageFields = ['role','content','name'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const maxWaiting = 5;
const ttl = 10 * 60_000;
const record = (obj,keys) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).every(key => keys.includes(key));
const label = (value,max) => typeof value === 'string' && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);

function prepare(body) {
    if (!record(body,fields) || !fields.every(key => Object.hasOwn(body,key)) ||
        typeof body.turn !== 'string' || !uuid.test(body.turn) || !tasks.has(body.task)) {
        throw new UserError('辅助请求需要有效的轮次和任务类型，只接受指定字段。');
    }
    const {model,messages} = body;
    if (!label(model,200) || !model || model.trim() !== model || model === 'agy-default') {
        throw new UserError('请为辅助任务指定具体的 AGY 模型。');
    }
    if (!Array.isArray(messages) || !messages.length || messages.length > 8192) {
        throw new UserError('辅助任务消息数量不符合要求。');
    }
    const lines = ['你正在完成一次独立的 SillyTavern ' + tasks.get(body.task) +
        '任务。请按以下消息的要求和格式直接交付文字结果，不操作计算机，不调用工具。'];
    let hasText = false;
    for (const m of messages) {
        if (!record(m,messageFields) || !Object.hasOwn(m,'role') || !Object.hasOwn(m,'content') ||
            !['system','user','assistant'].includes(m.role) || typeof m.content !== 'string' ||
            (Object.hasOwn(m,'name') && !label(m.name,128))) {
            throw new UserError('辅助任务只接受系统、用户、助手的纯文字消息。');
        }
        hasText ||= Boolean(m.content.trim());
        lines.push('[' + m.role + (m.name ? ' · ' + m.name : '') + ']\n' + m.content);
    }
    if (!hasText) throw new UserError('辅助任务没有可发送的文字。');
    const prompt = lines.join('\n\n');
    const bytes = Buffer.byteLength(prompt);
    if (bytes > capacity) throw new UserError('辅助任务超过 188000 字节，请精简上下文。没有分片或重发。');
    return {id:body.turn.toLowerCase(), model, prompt, bytes};
}

// The main chat never waits on this queue. Only new auxiliary sessions wait for
// it to become idle. Each admitted job owns a fresh tool-free session.
export class AuxiliaryQueue {
    #driver;
    #mainBusy;
    #waiting = [];
    #recent = new Map();
    #shutdown = new AbortController();
    #running;

    constructor(driver, mainBusy = () => false) {
        this.#driver = driver;
        this.#mainBusy = mainBusy;
    }

    async run(body, signal, emit) {
        const cancel = AbortSignal.any([signal,this.#shutdown.signal]);
        cancel.throwIfAborted();
        const input = prepare(body);
        const now = Date.now();
        for (const [id,expires] of this.#recent) if (expires <= now) this.#recent.delete(id);
        if (this.#recent.has(input.id)) throw new UserError('该辅助轮次已受理，未重复请求。',409);
        if (this.#waiting.length >= maxWaiting) throw new UserError('辅助任务排队已满，请稍后再试。',429);
        // Do not evict active or queued IDs even when a job outlives the TTL.
        this.#recent.set(input.id,Infinity);
        const job = {...input,signal:cancel,emit,at:now,...Promise.withResolvers()};
        const abort = () => {
            const index = this.#waiting.indexOf(job);
            if (index < 0) return;
            this.#waiting.splice(index,1);
            job.reject(Object.assign(new Error('ACP_CANCELLED'),{code:'ACP_CANCELLED'}));
            this.#positions();
        };
        job.abort = abort;
        cancel.addEventListener('abort',abort,{once:true});
        this.#waiting.push(job);
        this.#positions();
        this.#running ??= Promise.resolve().then(() => this.#drain());
        try {
            await job.promise;
        } finally {
            cancel.removeEventListener('abort',abort);
            this.#recent.set(input.id,Date.now()+ttl);
            if (this.#recent.size > 512) {
                for (const [id,expires] of this.#recent) {
                    if (expires !== Infinity) { this.#recent.delete(id); break; }
                }
            }
        }
    }

    #positions() {
        for (const [index,job] of this.#waiting.entries()) {
            if (job.position === index+1 || job.signal.aborted) continue;
            job.position = index+1;
            try { job.emit({event:'queued',position:job.position}); }
            catch { job.abort(); }
        }
    }

    async #drain() {
        try {
            while (this.#waiting.length) {
                if (this.#mainBusy()) {
                    await delay(50);
                    continue;
                }
                const job = this.#waiting.shift();
                job.signal.removeEventListener('abort',job.abort);
                this.#positions();
                try {
                    await this.#execute(job);
                    job.resolve();
                } catch (error) { job.reject(error); }
            }
        } finally {
            this.#running = undefined;
        }
    }

    async #execute({signal,model,prompt,bytes,at,emit}) {
        const elapsed = () => Math.max(0,Date.now()-at);
        const metrics = {queueMs:elapsed(),calls:0,sentBytes:0,fullBytes:bytes,limit:capacity,stage:'连接'};
        let session, result;
        try {
            try {
                signal.throwIfAborted();
                emit({event:'start',model});
                signal.throwIfAborted();
                session = await this.#driver.open({model,signal});
                signal.throwIfAborted();
                if (session.currentModel !== model) throw new UserError('辅助任务模型与选择不符，未发送。',502);
                metrics.stage = '生成';
                metrics.sentBytes = bytes;
                metrics.calls = 1;
                result = await this.#driver.send(session.id,prompt,{signal,onText:delta=>{
                    if (delta) metrics.firstMs ??= elapsed();
                }});
                signal.throwIfAborted();
                if (result?.stopReason !== 'end_turn' || typeof result.text !== 'string' || !result.text.trim()) {
                    throw new UserError('辅助任务未正常返回完整文字，未重试。',502);
                }
            } finally {
                if (session) await this.#driver.close(session.id);
            }
            signal.throwIfAborted();
        } catch (error) {
            // Never forward raw CLI errors, arbitrary upstream metadata or partial text.
            const failure = error instanceof UserError ? error : Object.assign(new Error('辅助任务失败'),{
                code:signal.aborted ? 'ACP_CANCELLED' : error?.code,
            });
            failure.metrics = {...metrics,totalMs:elapsed()};
            failure.usage = sumUsage(undefined,result?.usage ?? error?.usage);
            throw failure;
        }
        emit({event:'done',answer:{content:result.text},usage:sumUsage(undefined,result.usage),
            metrics:{...metrics,stage:'已返回',totalMs:elapsed()}});
    }

    async dispose() {
        this.#shutdown.abort();
        await this.#running;
    }
}
