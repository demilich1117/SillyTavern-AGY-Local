import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const valid = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const roles = {user:'玩家', assistant:'助手', system:'系统', developer:'开发者'};
const lines = text => text.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
const signature = m => hash([m.role,m.name||'',m.content]);

// Only permit ordered, whole-line omissions from material the session has seen.
// New facts, reordered lines and reworded summaries require a fresh prompt.
function extracted(old, text) {
    if (!old.lines) return false;
    const next=lines(text);
    if (!next.length || next.length>old.lines.length) return false;
    let pos=0;
    for (const line of next) {
        const i=old.lines.indexOf(hash(line),pos);
        if (i<0) return false;
        pos=i+1;
    }
    return true;
}

const normalRounds=8;
const adaptive=settings=>settings.reuseMode==='dynamic' && settings.adaptiveReuse===true;
// Local extension thresholds, independent of the model's context window and
// the per-submission byte limit. Never convert between bytes and tokens.
const forecastLimit=160_000, staleLimit=128_000;

export function limitFor(settings) {
    if (!settings.reuseMode) return settings.maxRounds;
    return Math.min(settings.maxRounds,adaptive(settings) ? 16 : normalRounds);
}

// A fresh full turn starts a new measurement series even when it was planned
// after comparing against an existing session. Incomplete series cannot earn
// extra rounds from a single later usage report.
export function adaptiveState(last, turn, usage, metrics) {
    if (!adaptive(turn.settings)) return;
    const prior=metrics.round>1 ? last?.adaptive : undefined;
    if (prior?.stop) return prior;
    if (!turn.long || (metrics.round>1 && !prior)) return {stop:'未连续核对原始聊天'};
    if (metrics.dropped || metrics.parts!==1) return {stop:'本次会话已触发超限裁剪或分片'};
    const {inputTokens:input,cachedReadTokens:cached}=usage??{};
    const tokens=input+cached;
    if (metrics.partialUsage || ![input,cached,tokens].every(n=>Number.isSafeInteger(n) && n>=0) || !tokens) {
        return {stop:'CLI 输入或缓存读数不完整'};
    }
    const growth=prior ? tokens-prior.tokens : 0;
    if (growth<0) return {stop:'CLI 上下文读数回落'};
    const forecast=tokens+Math.max(growth,prior?.growth??0);
    const staleBytes=prior ? prior.staleBytes+(turn.staleBytes??0) : 0;
    return {tokens,growth,forecast,staleBytes};
}

export function adaptiveReason(last,turn) {
    if (!adaptive(turn.settings) || last.rounds<normalRounds) return;
    const state=last.adaptive;
    if (!state || !turn.long) return '未连续核对原始聊天，按最新摘要重建';
    if (state.stop) return state.stop+'，按最新摘要重建';
    if (state.staleBytes>=staleLimit) return '摘要精简和动态提示替换累计达到 '+staleLimit+' 字节，按最新摘要重建';
    if (state.forecast>=forecastLimit) return '按最近两轮增长估算，继续沿用将达到 '+forecastLimit+' Token 的本地阈值';
}

// The verified player row and historical messages stay separate from system
// injections directly before this input. Re-send those injections every turn.
export function longLayout(body, history, plan, settings) {
    const hint=body.historyHint, proof=hint?.long;
    if (!settings.reuseMode || !history || !valid(proof?.through)) return;
    const {start,end}=history, raw=plan.messages;
    let cut=end-1;
    if (settings.reuseMode==='dynamic') {
        while (cut>start && raw[cut-1].role==='system') cut--;
        if (cut===start || raw[cut-1].role!=='assistant') cut=end-1;
    }
    const templates=new Map(), worldSlots=new Set();
    if (settings.reuseMode==='dynamic') {
        const shift=raw.length-hint.count;
        for (let i=shift;i<start;i++) {
            const id=proof.templates?.[i-shift];
            if (raw[i].role==='system' && valid(id)) templates.set(i,id);
        }
        if (Array.isArray(proof.worldSlots)) for (const i of proof.worldSlots) {
            if (Number.isInteger(i) && templates.has(i+shift)) worldSlots.add(i+shift);
        }
    }
    return {start,cut,end,templates,worldSlots,through:proof.through,before:proof.before,
        previous:proof.previous,id:body.turn,items:end-1-cut};
}

// Keep only lengths and fingerprints in the live session. Never log a digest,
// role name from the user, template, saved chat text or model output.
export function snapshot(turn, reply) {
    const {history,plan,long,mask}=turn;
    const cards=[];
    let budget=8192;
    function append(m,index,answer=false) {
        const card={role:m.role,bytes:Buffer.byteLength(m.content),digest:signature(m)};
        if (mask && index===mask.index) card.digest=mask.digest;
        if (long) {
            card.name=hash(m.name||'');
            card.template=long.templates.get(index);
            if (long.worldSlots.has(index)) card.world=true;
            // KOK can fold ST's name field into the one input it wraps.
            if (plan.input && !mask && index===long.end-1) card.player=hash(turn.process([m]));
            if (m.role==='assistant' && (answer || index>=long.start)) {
                const parts=lines(m.content);
                if (parts.length<=budget) {
                    card.lines=parts.map(hash);
                    budget-=parts.length;
                }
            }
        }
        cards.push(card);
    }
    const end=history?.end ?? plan.messages.length;
    for (let i=0;i<end;i++) {
        if (long && i>=long.cut && i<end-1) continue;
        append(turn.normalize(plan.messages[i]),i);
    }
    if (reply) append(reply,end,true);
    return {cards,start:history?.start,...(long && reply ? {
        source:long.through,id:long.id,items:long.items,
    } : {})};
}

function describe(card, m, index, start, size) {
    const place=index<start || (!index && card.role==='system')?'前置设定':index===size-1?'上轮回复':'历史';
    const label=place+' · 第 '+(index+1)+' 条'+roles[card.role]+'消息';
    if (!m || card.role!==m.role) return label+'位置或角色变化';
    const now=Buffer.byteLength(m.content);
    let details=label+'变化（'+card.bytes+' → '+now+' 字节）';
    if (card.role==='assistant' && now<card.bytes) details+='，可检查按深度精简、摘要或回复过滤';
    if (card.role==='system') details+='，可检查世界书、EJS 或系统注入';
    return details;
}

export function explainChange(last,turn) {
    const prior=last?.view;
    if (!prior) return;
    const {cards,start}=prior;
    const end=turn.history?.end ?? turn.plan.messages.length;
    for (let i=0;i<cards.length;i++) {
        const m=i<end ? turn.normalize(turn.plan.messages[i]) : null;
        if (!m || cards[i].digest!==signature(m)) return describe(cards[i],m,i,start,cards.length);
    }
    return '合并后的消息边界或本轮发送格式变化';
}

// Decide on the same raw rows ST supplied. The offset is independently checked
// against the host's actual merged prompt before slicing anything from it.
export function followHistory(last,turn) {
    const prior=last.view, current=turn.long;
    if (!prior?.source && !current) return;
    const fail=diagnostic=>({reason:'设定或历史内容变化',diagnostic});
    if (!current || !prior?.source) return fail('未能连续确认酒馆历史边界，按原顺序重建');
    if (current.before!==prior.source) return fail('酒馆保存的旧消息、候选或历史顺序变化');
    if (current.previous!==prior.id) return fail('未能核对上轮保存的回复，可能已编辑或切换候选');
    const {cards,start}=prior;
    if (current.start!==start || current.cut!==cards.length) return fail('历史起点或消息数量变化，检查记忆注入和旧楼移除');
    const raw=turn.plan.messages, sent=turn.plan.promptMessages ?? raw;
    const updates=[];
    let reduced=0, staleBytes=0;
    for (let i=0;i<cards.length;i++) {
        const old=cards[i], m=turn.normalize(raw[i]);
        const mismatch=()=>fail(describe(old,m,i,start,cards.length));
        if (m.role!==old.role || signature(m)!==signature(turn.normalize(sent[i]))) return mismatch();
        if (old.template!==current.templates.get(i)) {
            const label='第 '+(i+1)+' 条系统提示';
            if (Boolean(old.world)!==current.worldSlots.has(i)) return fail(label+'的世界书来源未能连续核对');
            if (old.world) return fail(label+'对应的世界书原文、角色设定或格式发生变化');
            return fail(label+(old.template && current.templates.has(i)?'的 EJS 模板来源变化':'的模板标识未能连续核对'));
        }
        if (old.digest===signature(m)) continue;
        if (old.player && old.player===hash(turn.process([m]))) continue;
        if (hash(m.name)!==old.name) return mismatch();
        if (old.template && (m.content.trim() || old.world)) {
            updates.push({index:i+1,content:m.content});
            staleBytes+=old.bytes;
        } else if (i>=start && old.role==='assistant' && extracted(old,m.content)) {
            reduced++;
            staleBytes+=Math.max(0,old.bytes-Buffer.byteLength(m.content));
        } else return mismatch();
    }
    const prefix=turn.process(turn.raw.slice(0,current.cut));
    const offset=prefix.length;
    if (!offset || offset>=turn.promptMessages.length ||
        hash(prefix)!==hash(turn.promptMessages.slice(0,offset)) ||
        !turn.promptMessages.slice(offset).some(m=>m.role==='user')) {
        return fail('酒馆合并了旧历史与本轮输入，无法安全拆分');
    }
    const notes=['已核对原始聊天'];
    if (reduced) notes.push(reduced+' 条助手消息仅精简原文');
    const worlds=updates.filter(({index})=>current.worldSlots.has(index-1)).length;
    if (current.worldSlots.size) notes.push(worlds?'已更新 '+worlds+' 段世界书关联提示':'世界书关联提示未变');
    if (updates.length>worlds) notes.push('已更新 '+(updates.length-worlds)+' 段 EJS 系统提示');
    if (current.items) notes.push('已重发输入前 '+current.items+' 条系统注入');
    else if (prior.items) notes.push('上轮临时注入已结束');
    return {reason:'',offset,updates,staleBytes,diagnostic:notes.join(' · ')};
}
