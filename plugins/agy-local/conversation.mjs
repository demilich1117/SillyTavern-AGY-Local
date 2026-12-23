import { createHash } from 'node:crypto';
import { adaptKok, decodeKok, transformedInput } from './kok.mjs';
import { capacity, compact, preferences, splitPrompt, sumUsage } from './capacity.mjs';
import { adaptiveReason, adaptiveState, explainChange, followHistory, limitFor, longLayout, snapshot } from './reuse.mjs';
import { fixedSections, remember } from './fixed.mjs';

export class UserError extends Error {
    constructor(message, status = 422) {
        super(message);
        this.status = status;
    }
}
const requireThat = (cond, message) => { if (!cond) throw new UserError(message); };
const actions = {
    normal: '根据当前设定和对话，完成这一轮回复。',
    regenerate: '重新生成这一轮回复，只交付新的版本。',
    swipe: '在同一位置写出另一版回复，不回顾或比较其他候选。',
    continue: '从最后的断点继续，只交付新增文字，不复述前文。',
    impersonate: '代写用户的下一次发言，不接着替其他角色作答。',
};
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const name = x => typeof x === 'string' ? x.replace(/[\r\n]/g, ' ').slice(0, 128) : '';
function normalize(m) {
    let content = m.content;
    if (Array.isArray(content)) {
        requireThat(content.every(p => p?.type === 'text' && typeof p.text === 'string'),
            '本机 AGY 暂只接收文字，请移除图片、音频或其他附件。');
        content = content.map(p => p.text).join('\n');
    }
    requireThat(typeof content === 'string', '消息缺少文本，请检查预设和其他工具。');
    return { role: m.role, name: name(m.name), content };
}

function kokCall(func, ...args) {
    try { return func(...args); }
    catch (e) {
        // Protocol validators use constant, user-readable messages. Never relay parser errors.
        throw new UserError(e.constructor === Error ? e.message : 'KOK 数据格式无法识别。');
    }
}

function historyBounds(body, plan) {
    const hint = body.historyHint;
    // A replacement still starts a fresh session. Save its verified history
    // without this turn's tail so the next normal input can follow the new reply.
    if (!hint || !['normal','regenerate','swipe'].includes(body.type) || body.processing === 'single') return;
    const {start, end, count} = hint;
    if (![start,end,count].every(Number.isInteger) || start<0 || start>=end || end>count) return;
    // KOK can add an initial system contract to a chat with no leading system message.
    const shift = plan.messages.length-count;
    if (shift !== 0 && !(shift === 1 && (plan.output || plan.immersion) &&
        plan.messages[0].role === 'system' && plan.messages[1]?.role !== 'system')) return;
    if (plan.messages[end-1+shift]?.role !== 'user') return;
    const compactFrom = body.type === 'normal' && Number.isInteger(hint.compactFrom) ? hint.compactFrom+shift : null;
    return {start:start+shift,end:end+shift,compactFrom};
}

function prepare(body, processMessages) {
    requireThat(typeof body.type === 'string' && Object.hasOwn(actions, body.type), '仅支持主聊天。');
    requireThat(typeof body.scope === 'string' && /^[a-f0-9-]{36}$/.test(body.scope), '请重新打开聊天。');
    requireThat(typeof body.model === 'string' && body.model.trim() && body.model.length <= 200 && !/[\u0000-\u001f]/.test(body.model), '请选择可用的 AGY 模型。');
    requireThat(Array.isArray(body.messages) && body.messages.length > 0 && body.messages.length <= 8192, '消息数量不符合要求。');
    requireThat(body.kokMode === undefined || ['text','native'].includes(body.kokMode), '未知的 KOK 调用方式。');
    const plan = kokCall(adaptKok, body, body.kokMode === 'native');
    const settings = preferences(body.settings);
    const history = historyBounds(body, plan);
    const long=longLayout(body,history,plan,settings);
    const process = rows => processMessages(rows.map(normalize), body).map(normalize);
    // ST strict processing folds the trailing system instructions into the last player line.
    // Determine the digest before that merge, but send the complete, original ordering.
    const messages = process(history ? plan.messages.slice(0,history.end) : plan.messages);
    const source = plan.promptMessages ?? plan.messages;
    // Mark EJS slots before the host merges adjacent system rows. A later
    // replacement always refers to a label present in the initial prompt.
    const raw = long?.templates.size ? source.map((m,i)=>long.templates.has(i)
        ? {...m,content:'[动态系统段 '+(i+1)+']\n'+normalize(m).content+'\n[动态系统段 '+(i+1)+' 结束]'} : m) : source;
    const promptMessages = plan.promptMessages || history ? process(raw) : messages;
    const omit = (index,count) => process([...raw.slice(0,index), ...raw.slice(index+count)]);
    requireThat(messages.some(m => m.content.trim()), '没有可发送的文字。');
    const actor = name(body.actor), player = name(body.player);
    const hint=body.historyHint;
    const proof=settings.fixedReuse && long && hint.long.fixed;
    const profile=typeof proof?.profile==='string' && /^[a-f0-9]{64}$/.test(proof.profile) &&
        /^[a-f0-9]{64}$/.test(hint.presetRevision) ? hash([proof.profile,hint.presetRevision,actor,body.processing]) : undefined;
    const speaker=history && ['field','content'].includes(hint?.speaker) ? hint.speaker : 'none';
    const scope={
        '聊天或角色变化':hash([body.scope,actor,player,body.groups]),
        '模型变化':hash(body.model),
        '预设或消息格式变化':hash([body.processing,hint?.presetRevision,speaker]),
        'KOK 设置变化':hash([plan.input,plan.output,plan.strict,plan.immersion,plan.native,hint?.obfuscation]),
        '会话选项变化':hash([settings.trimSpaces,settings.overflow,settings.reuseMode,settings.fixedReuse,settings.adaptiveReuse]),
        '角色卡或固定提示来源变化':profile,
    };
    const index=history?.end-1;
    const mask=history && typeof hint.playerHash==='string' && /^[a-f0-9]{64}$/.test(hint.playerHash) &&
        transformedInput(plan.messages[index],hint.obfuscation,player)
        ? {index,digest:hint.playerHash} : undefined;
    return { actor, player, messages, promptMessages, plan, scope, settings, history, omit, process, speaker, mask, long, normalize, raw,
        profile, fixed:profile && proof.spans };
}

function nativeInstructions({ material, output, immersion }) {
    const steps = ['只允许使用 koklocal 的以下 MCP 工具。用 call_mcp_tool，ServerName 为 koklocal，ToolName 和 Arguments 见下。参数已完整给出，不读文件。'];
    if (material) steps.push('先调用 kok_read_input 一次，Arguments 为 ' + JSON.stringify({request_id:material.request_id}) +
        '。等待结果后按提示处理 input。');
    if (output) steps.push('最后实际调用一次 kok_emit_answer 提交，Arguments 为 ' +
        (immersion ? '{"status":"completed 或 partial 或 unable 三者之一","content":"本轮正文"}' : '{"content":"本轮正文"}') +
        '。成功后立即结束，不在对话中重复。');
    else steps.push('直接回复完整正文，不要复述工具过程。');
    return steps.join('\n');
}

function render(turn, type, offset, fixed) {
    const header = offset ? '同一聊天的新增内容。沿用之前的设定，注意本轮指令。'
        : '你正在 SillyTavern 的纯文本会话中。请根据下列按原顺序排列的设定和对话执行本轮任务。' +
            (turn.plan.native ? '不要操作计算机。' : '不要操作计算机或调用工具。');
    const lines = (fixed?.messages??turn.promptMessages).slice(offset).map(({role, name, content}) =>
        '[' + role + (name ? ' · ' + name : '') + ']\n' + content);
    const reminder = turn.plan.native ? '\n' + nativeInstructions(turn.plan) :
        turn.plan.output ? ' 本轮交付请按前述 [[KOK_EMIT_1]] 标记和 JSON 格式提交' +
        (turn.plan.immersion ? ' status、content。' : ' content。') : '';
    const changes=offset ? (turn.updates??[]).map(({index,content})=>content.trim()
        ? '[动态系统段 '+index+' 更新，完整替换该段旧值]\n'+content+'\n[动态系统段 '+index+' 结束]'
        : '[动态系统段 '+index+' 已清空，不再沿用该段旧值]') : [];
    if (turn.long && turn.settings.reuseMode==='dynamic') {
        changes.push('[本轮提示范围]\n输入前紧邻的临时系统注入及尾部提示仅对当轮有效，不沿用上轮临时内容。');
    }
    if (fixed?.instruction) changes.push(fixed.instruction);
    return [header, '角色 ' + (turn.actor || '未命名') + ' ｜ 用户 ' + (turn.player || '未命名'), ...changes,
        ...lines, '[本轮操作]\n' + actions[type] + (turn.history && turn.history.end < turn.plan.messages.length
            ? ' 本轮尾部提示只用于当前回复，同类要求以本轮提供的内容为准。' : '') +
        ' 直接交付所需内容，保留指定格式。' + reminder].join('\n\n');
}

// The saved chat contains the unmodified player message. KOK transforms only
// the current input. Use a digest marker in the comparison copy on both turns,
// before ST merges adjacent rows. Neither the marker nor the original player
// text is inserted into the actual ACP prompt or the MCP payload here.
function marked(rows, mask) {
    const copy=rows.slice();
    copy[mask.index]={role:'user',content:mask.digest};
    return copy;
}
function matchesOriginal(row, digest) {
    return row?.role==='user' && typeof row.content==='string' &&
        hash([row.role,row.name||'',row.content])===digest;
}

function rebuildReason(last, turn, type, fallback) {
    if (type !== 'normal') return ({continue:'续写', regenerate:'重生成', swipe:'滑动候选', impersonate:'代写'})[type];
    if (!last || last.fresh) return fallback || '首次发送';
    for (const key of Object.keys(turn.scope)) if (last.scope[key]!==turn.scope[key]) return key;
    if (last.rounds >= limitFor(turn.settings)) return turn.settings.reuseMode ? '按最新摘要重建' : '到达轮数上限';
    const why=adaptiveReason(last,turn);
    if (why) {
        turn.diagnostic=why;
        return '按最新摘要重建';
    }
    const follow=followHistory(last,turn);
    if (follow) {
        Object.assign(turn,follow);
        return follow.reason;
    }
    let {messages,promptMessages}=turn;
    const n=last.count;
    if (n>=messages.length || n>=promptMessages.length || !messages.slice(n).some(m=>m.role==='user')) return '缺少连续的新输入';
    if (last.mask) {
        const {index,digest}=last.mask;
        const raw=turn.plan.messages, prompt=turn.plan.promptMessages ?? raw;
        if (!turn.history || index<turn.history.start || index>=turn.history.end-1 ||
            !matchesOriginal(raw[index],digest) || !matchesOriginal(prompt[index],digest)) return '上轮玩家输入或历史位置变化';
        const past=turn.process(marked(raw.slice(0,turn.history.end),last.mask));
        const sent=turn.process(marked(prompt,last.mask));
        if (past.length!==messages.length || sent.length!==promptMessages.length) return '历史合并方式变化';
        messages=past;
        promptMessages=sent;
    }
    if (hash(messages.slice(0,n))!==last.digest || hash(promptMessages.slice(0,n))!==last.digest) {
        return hash(messages.slice(0,n-1)) === last.beforeAnswer ? '上次回复与酒馆记录不同' : '设定或历史内容变化';
    }
    return '';
}

function acceptedHistory(turn, type, visible) {
    const {settings,actor,speaker,process,mask}=turn;
    let reply;
    const rows=mask ? process(marked(turn.plan.messages.slice(0,turn.history.end),mask)) : turn.messages.slice();
    if (type==='continue' && rows.at(-1).role==='assistant') {
        const last=rows.at(-1);
        const text=last.content+visible;
        rows[rows.length-1]={...last,content:settings.trimSpaces ? text.trim() : text};
    } else {
        reply={role:'assistant',name:'',content:settings.trimSpaces ? visible.trim() : visible};
        // In ST 1.19.1, names_behavior can prefix the content or set the
        // sanitized completion name. Apply the same post-processing to the
        // predicted speaker field without accepting arbitrary name changes.
        if (speaker==='content' && actor) reply.content=actor+': '+reply.content;
        if (speaker==='field' && actor) reply.name=actor.replace(/[^a-zA-Z0-9_]/g,'_').slice(0,64);
        rows.push(reply.name ? process([reply]).at(-1) : reply);
    }
    const view=snapshot(turn,reply);
    return {mask,count:rows.length,digest:hash(rows),beforeAnswer:hash(rows.slice(0,-1)),view};
}

function planPrompt(turn, type, last, reason) {
    const {plan,settings,history}=turn;
    const full=render(turn,type,0);
    const extra=plan.material ? Buffer.byteLength(JSON.stringify(plan.material)) : 0;
    let fullBytes=Buffer.byteLength(full)+extra;
    const reuse=!reason;
    const offset=reuse ? turn.offset??last.count : 0;
    let prompt=reuse ? render(turn,type,offset) : full;
    let size=Buffer.byteLength(prompt)+extra;
    let fixedNote='';
    const fixed=fixedSections(turn,offset,last?.definitions,turn.observations);
    turn.learned=fixed?.learned;
    turn.definitions=reuse ? last.definitions : undefined;
    if (fixed?.messages) {
        const marked=render(turn,type,offset,fixed);
        const bytes=Buffer.byteLength(marked)+extra;
        // Never cause a split or a compaction just to establish references.
        const canLearn=reuse && fixed.added && last.rounds+1<limitFor(settings) && bytes<fullBytes;
        if (bytes<=capacity && (!reuse || bytes<size || canLearn)) {
            fixedNote=[fixed.references && '原位引用 '+fixed.references+' 条固定提示'+(size>bytes?'，少发 '+(size-bytes)+' B':''),
                fixed.added && '已标记 '+fixed.added+' 条固定提示原文'].filter(Boolean).join(' · ');
            if (!reuse) fullBytes=bytes;
            turn.definitions=new Map([...(turn.definitions??[]),...fixed.definitions]);
            prompt=marked;
            size=bytes;
        }
    }
    if (reuse && turn.updates?.length && size>=fullBytes) {
        turn.diagnostic='已按当前设定完整重建';
        return planPrompt(turn,type,last,'动态更新不小于全量');
    }
    const metrics={reason:reason||'沿用会话', fullBytes, sentBytes:size, limit:capacity,
        round:reuse ? last.rounds+1 : 1, maxRounds:limitFor(settings), idleMinutes:settings.idleMinutes,
        parts:1, dropped:reuse ? last.dropped ?? 0 : 0, tail:history ? plan.messages.length-history.end : 0};
    const detail=turn.diagnostic ?? (['设定或历史内容变化','上次回复与酒馆记录不同','缺少连续的新输入'].includes(reason)
        ? explainChange(last,turn) : null);
    const bounds=!history ? '未确认历史边界，按完整消息核对' :
        settings.reuseMode && !turn.long ? '未取得原始聊天校验信息，仅严格核对' : '';
    const world=!reuse && turn.long?.worldSlots.size ? '已识别 '+turn.long.worldSlots.size+' 段世界书关联提示' : '';
    const learning=fixed?.observing ? fixed.observing+' 条提示继续观察，已发原文' : '';
    metrics.diagnostic=[detail || (turn.long && !reuse ? '使用酒馆当前的历史和摘要' : ''),world,fixedNote,learning,bounds].filter(Boolean).join(' · ');
    const reject=message=>{throw Object.assign(new UserError(message),{metrics:{...metrics,sentBytes:0,parts:0}});};
    if (size<=capacity) return {reuse,metrics,parts:[{prompt}]};
    const warning='本轮提示 '+size+' 字节，超过 188000 字节上限。';
    if (reuse) reject(warning+'请缩短本轮输入或尾部提示。');
    if (settings.overflow==='compact') {
        const cut=compact(history,plan.messages,(at,count)=>render({...turn,promptMessages:turn.omit(at,count)},type,0),extra);
        if (!cut) reject(warning+'可确认的旧对话不足，已保留设定和当前输入。');
        prompt=cut.prompt;
        metrics.sentBytes=Buffer.byteLength(prompt)+extra;
        metrics.dropped=cut.dropped;
        return {reuse,metrics,parts:[{prompt}]};
    }
    if (settings.overflow==='split') {
        if (plan.input || plan.output || plan.immersion) reject(warning+'KOK 工具或沉浸模式不支持分片。');
        const parts=splitPrompt(prompt);
        if (!parts) reject(warning+'需要超过 6 片，请缩短上下文。');
        metrics.parts=parts.length;
        metrics.sentBytes=parts.reduce((sum,p)=>sum+Buffer.byteLength(p.prompt),0);
        return {reuse,metrics,parts};
    }
    reject(warning+'请精简上下文或在扩展中选择超限处理。没有分片或重发。');
}

// Only retain digests of accepted history, never a local copy of the conversation.
export class Conversation {
    constructor(driver, idleMs = 30 * 60_000, processMessages = messages => messages, learning) {
        this.driver = driver;
        this.processMessages = processMessages;
        this.idleMs = idleMs;
        this.seen = new Map();
        this.learning = learning;
        this.profiles = learning?.profiles ?? new Map();
    }

    learningStatus() {
        return {count:this.profiles.size,available:this.learning?.available===true};
    }

    async forget() {
        return this.exclusive(async () => {
            try {
                if (this.learning) await this.learning.clear();
                else this.profiles.clear();
            } catch {
                throw new UserError('本地学习文件无法清空，请检查酒馆用户目录的写入权限。',500);
            }
            return {ok:true,...this.learningStatus()};
        });
    }

    async reset(reason = '手动重置') {
        clearTimeout(this.timer);
        const match = this.session;
        this.session = undefined;
        this.resetReason = reason;
        if (match) await this.driver.close(match.id);
    }
    keep() {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.reset('空闲到期').catch(() => {}), this.session?.idleMs ?? this.idleMs).unref();
    }
    async exclusive(fn) {
        if (this.busy) throw new UserError('上一轮尚未结束，请先停止或等待完成。', 409);
        this.busy = true;
        clearTimeout(this.timer);
        try { return await fn(); }
        finally { this.busy = false; if (this.session) this.keep(); }
    }
    alive() {
        return Boolean(this.session) && this.driver.isAlive?.(this.session.id) !== false;
    }
    async models(signal) {
        if (this.alive()) return this.session.models;
        return this.exclusive(async () => {
            if (this.session) await this.reset('连接已断开');
            const ready = await this.driver.open({signal});
            this.session = { ...ready, fresh: true };
            return ready.models;
        });
    }
    async run(body, signal, emit) {
        return this.exclusive(async () => {
            requireThat(typeof body.turn === 'string' && /^[a-f0-9-]{36}$/.test(body.turn), '缺少有效轮次。');
            const now = Date.now();
            for (const [id, at] of this.seen) if (now - at > 600_000) this.seen.delete(id);
            if (this.seen.has(body.turn)) throw new UserError('该轮已处理，未重复请求。', 409);
            signal.throwIfAborted();
            const turn = prepare(body, this.processMessages);
            turn.observations=this.profiles.get(turn.profile);
            const {scope, plan, settings} = turn;
            if (this.session && !this.alive()) await this.reset('连接已断开');
            const last=this.session;
            const planned=rebuildReason(last,turn,body.type,this.resetReason);
            const {reuse,parts,metrics}=planPrompt(turn,body.type,last,planned);
            if (!reuse && turn.observations?.size && turn.learned?.size && this.learning?.available) {
                metrics.diagnostic+=' · 已匹配本地学习记录';
            }
            const reason=metrics.reason;
            this.seen.set(body.turn, now);
            if (this.seen.size > 256) this.seen.delete(this.seen.keys().next().value);
            const model = body.model === 'agy-default' ? '' : body.model;
            let usage, result, submittedBytes=0;
            const reports=parts.length>1 && {inputTokens:0,cachedReadTokens:0,cachedWriteTokens:0,totalTokens:0};
            function addUsage(part) {
                usage=sumUsage(usage,part);
                if (reports && part) for (const key of Object.keys(reports)) {
                    if (Number.isSafeInteger(part[key]) && part[key]>=0) reports[key]++;
                }
            }
            function finalUsage() {
                if (!reports) return usage;
                // Never combine input and cache counts from different subsets of calls.
                if (metrics.calls && reports.totalTokens!==parts.length) metrics.partialUsage=true;
                if (!usage) return;
                for (const key of Object.keys(reports)) {
                    if (reports[key] !== (key==='totalTokens' ? parts.length : metrics.calls)) delete usage[key];
                }
                return Object.keys(usage).length ? usage : undefined;
            }
            const elapsed=()=>Math.max(0,Date.now()-now);
            metrics.calls=0;
            metrics.stage='连接';
            try {
                if (!reuse && !(!plan.native && last?.fresh && (!model || model === last.currentModel))) {
                    await this.reset(reason);
                    signal.throwIfAborted();
                    const kok = plan.native ? { input:plan.input, output:plan.output, immersion:plan.immersion } : undefined;
                    this.session = await this.driver.open({ model, signal, kok });
                }
                const session = this.session;
                session.fresh = false;
                session.idleMs = body.settings?.idleMinutes !== undefined ? settings.idleMinutes*60_000 : this.idleMs;
                const buffered = parts.length>1 || Boolean(plan.native) || plan.output || plan.immersion || !body.stream;
                metrics.stage='生成';
                emit({ event:'start', v:'1.6.2', reuse, buffered, native:Boolean(plan.native), input:plan.input,
                    output:plan.output, model:session.currentModel||model, metrics:{...metrics} });
                for (const {prompt,ack} of parts) {
                    signal.throwIfAborted();
                    metrics.calls++;
                    submittedBytes+=Buffer.byteLength(prompt)+(plan.material?Buffer.byteLength(JSON.stringify(plan.material)):0);
                    metrics.stage=ack ? '接收分片' : '生成';
                    result = await this.driver.send(session.id, prompt, {
                        signal, material:plan.material, onText: delta => {
                            if (ack) return;
                            if (delta) metrics.firstMs ??= elapsed();
                            if (!buffered) emit({event:'text', delta});
                        },
                    });
                    addUsage(result.usage);
                    signal.throwIfAborted();
                    requireThat(result.stopReason === 'end_turn', '回复未正常结束。');
                    if (ack) requireThat(result.text.trim()===ack,'分片回执不匹配，已停止后续请求。');
                    else if (parts.length>1) requireThat(!/\[\[AGY_NEXT_\d+\]\]/.test(result.text),'分片末次回复含接收回执，未交付正文。');
                }
                metrics.stage='校验';
                if (plan.native && plan.input) requireThat(result.read === true, 'AGY 未实际读取本轮 KOK 输入。');
                const answer = kokCall(decodeKok, result.text, plan, result.receipt);
                const receipt = answer.tool_calls && JSON.parse(answer.tool_calls[0].function.arguments);
                const visible = receipt?.content ?? answer.content;
                const blocked = receipt?.status && receipt.status !== 'completed';
                if (!blocked && body.type !== 'impersonate') {
                    Object.assign(session,{scope,...acceptedHistory(turn,body.type,visible),
                        rounds:metrics.round,dropped:metrics.dropped,definitions:turn.definitions,
                        adaptive:adaptiveState(last,turn,usage,metrics)});
                    if (body.type==='normal' && metrics.parts===1 && !metrics.dropped && turn.learned?.size) {
                        remember(this.profiles,turn.profile,turn.learned);
                        await this.learning?.save();
                    }
                    if (this.learning && settings.fixedReuse) metrics.learning=this.learningStatus();
                } else await this.reset(blocked?'上次未完成':'代写结束');
                metrics.stage=blocked ? '未完成' : '已返回';
                metrics.totalMs=elapsed();
                emit({event:'done', ...(buffered ? {answer} : {}), usage:finalUsage(), metrics, blocked:Boolean(blocked),
                    ...(plan.native ? { read:result.read === true, submitted:Boolean(result.receipt) } : {}) });
            } catch (err) {
                if (err instanceof Error && Object.isExtensible(err)) {
                    addUsage(err.usage);
                    err.usage=finalUsage();
                    err.metrics={...metrics,sentBytes:submittedBytes,totalMs:elapsed()};
                }
                await this.reset('上一轮取消或失败');
                throw err;
            }
        });
    }
}
