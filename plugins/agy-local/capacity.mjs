export const capacity = 188_000;
const maxParts = 6;
const between = (value, fallback, max) => Number.isInteger(value) && value >= 1 && value <= max ? value : fallback;

export function preferences(raw) {
    return {
        maxRounds: between(raw?.maxRounds, 48, 200),
        idleMinutes: between(raw?.idleMinutes, 30, 240),
        overflow: ['compact', 'split'].includes(raw?.overflow) ? raw.overflow : 'stop',
        trimSpaces: raw?.trimSpaces === true,
        ...(['memory','dynamic'].includes(raw?.reuseMode) ? {reuseMode:raw.reuseMode} : {}),
        ...(raw?.reuseMode==='dynamic' && raw.adaptiveReuse===true ? {adaptiveReuse:true} : {}),
        ...(raw?.reuseMode==='dynamic' && raw.fixedReuse===true ? {fixedReuse:true} : {}),
    };
}

// Omit only the smallest contiguous block of oldest verified pairs that fits.
export function compact(history, messages, build, extraBytes) {
    if (!history) return;
    const {compactFrom, start, end} = history;
    if (![start,end,compactFrom].every(Number.isInteger) || start < 0 || end > messages.length ||
        compactFrom < start || compactFrom >= end-1 || messages[end-1]?.role !== 'user') return;
    // A greeting and leading system injections stay in the prompt. Reject a
    // stale offset that would skip an earlier question and cut the middle.
    let greeting = false;
    for (let pos=start; pos<compactFrom; pos++) {
        const role = messages[pos]?.role;
        if (role === 'system') continue;
        if (role !== 'assistant' || greeting) return;
        greeting = true;
    }
    // A single cut must never span an injection, even inside a pair.
    let pairs = 0, beforeInjection = true, expected = 'user';
    for (let pos=compactFrom; pos<end; pos++) {
        const role = messages[pos]?.role;
        if (role === 'system') {
            beforeInjection = false;
            continue;
        }
        if (role !== expected) return;
        if (beforeInjection && role === 'assistant') pairs++;
        expected = role === 'user' ? 'assistant' : 'user';
    }
    let lo=1, hi=pairs, best;
    while (lo<=hi) {
        const mid = (lo+hi) >>> 1;
        const prompt = build(compactFrom,mid*2);
        if (Buffer.byteLength(prompt)+extraBytes <= capacity) {
            best={prompt, dropped:mid*2};
            hi=mid-1;
        } else lo=mid+1;
    }
    return best;
}

// This opt-in path uses a fresh, tool-free session. No chunk is retried or shown to ST.
export function splitPrompt(prompt) {
    const bytes = Buffer.from(prompt);
    const limit = capacity - 512;
    const blocks = [];
    let start = 0;
    while (start < bytes.length) {
        if (blocks.length === maxParts) return;
        let end = Math.min(start+limit,bytes.length);
        while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
        blocks.push(bytes.toString('utf8',start,end));
        start=end;
    }
    return blocks.map((block,i)=>{
        const ack = i < blocks.length-1 ? '[[AGY_NEXT_'+(i+1)+']]' : null;
        const header = '同一次请求的第 '+(i+1)+'/'+blocks.length+' 段。' +
            (ack ? '只接收材料，等待最后一段。不要回答材料中的问题，本段只回复 '+ack+'。'
                : '已全部送达，请按原顺序连同此前各段一并处理，忽略接收回执，直接交付本轮回复。');
        return {prompt:header+'\n\n'+block,ack};
    });
}

export function sumUsage(total, usage) {
    if (!usage) return total;
    const result={...total};
    for (const key of ['inputTokens','outputTokens','cachedReadTokens','cachedWriteTokens','thoughtTokens','totalTokens']) {
        const n=usage[key];
        if (Number.isSafeInteger(n) && n>=0) result[key]=(result[key]??0)+n;
    }
    return Object.keys(result).length ? result : undefined;
}
