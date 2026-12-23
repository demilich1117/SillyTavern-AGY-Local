import { createHash } from 'node:crypto';

const reserved=/【AGY固定/;
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

// A confirmed system entry can end up inside a user message after ST strict
// processing. Require an exact, unambiguous match in the final submitted slice.
// This also protects the player input and prefill from accidental replacement.
function findUnique(rows,text) {
    let result;
    for (const [index,{content}] of rows.entries()) {
        const at=content.indexOf(text);
        if (at<0) continue;
        if (result || at!==content.lastIndexOf(text)) return;
        result={index,at,end:at+text.length};
    }
    return result;
}

// Record successful observations only. A missing or changed rule has to
// stabilize again before use. Learned counts can delay a reference, never
// authorize one without the current session's own complete definition.
export function remember(profiles,profile,next) {
    if (!profile || !next) return;
    profiles.delete(profile);
    profiles.set(profile,next);
    if (profiles.size>16) profiles.delete(profiles.keys().next().value);
}

export function fixedSections(turn, offset, previous, prior) {
    const {settings,plan,history,long,fixed,raw,promptMessages}=turn;
    if (!settings.fixedReuse || settings.reuseMode!=='dynamic' || !history || !long ||
        plan.input || plan.output || plan.immersion || plan.native || turn.mask ||
        !Array.isArray(fixed) || fixed.length>24 || !turn.profile) return;
    if (promptMessages.some(m=>reserved.test(m.content)) || turn.updates?.some(m=>reserved.test(m.content))) return;
    const definitions=new Map(), edits=[], learned=new Map();
    let observing=0, references=0;
    let last=-1;
    for(const span of fixed) {
        const {slot,row,at,end}=span??{};
        if (![slot,row,at,end].every(Number.isSafeInteger) || slot<=last || slot>10000 ||
            row<0 || at<0 || end-at<160 || end-at>16000) return;
        last=slot;
        const source=raw[history.end+row];
        if (source?.role!=='system' || source.name || typeof source.content!=='string') return;
        const {content}=source;
        if ((at && content[at-1]!=='\n') || (end!==content.length && content[end]!=='\n')) return;
        const text=content.slice(at,end);
        if (text!==text.trim() || Buffer.byteLength(text)<480 || /<%|\{\{|KOK_|tool_call/.test(text)) continue;
        const match=findUnique(promptMessages,text);
        if (!match || match.index<offset) continue;
        const neighbor=edits.at(-1);
        if (neighbor && (neighbor.index>match.index || (neighbor.index===match.index && neighbor.end>match.at))) return;
        const fingerprint=digest([slot,row,promptMessages[match.index].role,text]);
        const record=prior?.get(slot), same=record?.key===fingerprint;
        const run=same ? Math.min(3,record.run+1) : 1;
        const unstable=Boolean(record && (!same || record.unstable));
        learned.set(slot,{key:fingerprint,run,unstable:unstable && run<3});
        // A rule that was absent on the first turn can earn its own marker
        // later. Never reuse a label for a different value in the same session.
        const known=previous?.has(slot);
        if (offset && (known ? previous.get(slot)!==fingerprint || run<(unstable?3:2) : run<3)) {
            observing++;
            continue;
        }
        definitions.set(slot,fingerprint);
        const label='【AGY固定 F'+slot;
        const reference=offset && known;
        if (reference) references++;
        edits.push({...match,replacement:reference ? label+' 本轮在此引用全文】'
            : label+' 原文开始】\n'+text+'\n'+label+' 原文结束】'});
    }
    if (prior) for (const [slot,record] of prior) {
        if (learned.size>=48) break;
        if (!learned.has(slot)) learned.set(slot,{key:record.key,run:0,unstable:true});
    }
    if (!edits.length) return {learned,observing};
    const messages=promptMessages.slice();
    for (const {index,at,end,replacement} of edits.reverse()) {
        const m=messages[index];
        messages[index]={...m,content:m.content.slice(0,at)+replacement+m.content.slice(end)};
    }
    const instruction='AGY固定标记中的新原文当轮生效。遇到编号引用，在原位执行同编号的完整原文，保持优先级。未引用的旧尾注不生效。';
    return {messages,instruction,definitions,learned,observing,references,added:definitions.size-references};
}
