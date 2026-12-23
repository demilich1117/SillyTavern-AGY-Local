// Match the host's Message objects to the final chat array before KOK rewrites it.
// Only offsets, mode flags and digests travel as history hints.
const clean = text => text.replace(/\r/g,'').trim();
function matches(row, chat) {
    if (!chat || chat.is_system || typeof chat.mes !== 'string' ||
        row.role !== (chat.is_user ? 'user' : 'assistant') || typeof row.content !== 'string') return false;
    const actual = clean(row.content), expected = clean(chat.mes);
    return Boolean(expected) && (actual === expected || Boolean(chat.name && actual === chat.name + ': ' + expected));
}

export function historyBounds(root, messages, chat) {
    if (!Array.isArray(root?.collection) || !Array.isArray(messages) || !Array.isArray(chat)) return;
    const rows = root.collection.flatMap(item => item?.collection ?? [item]).filter(row => row?.content || row?.tool_calls);
    const inHistory = row => /^chatHistory-\d+$/.test(row.identifier);
    if (!rows.length || rows.length !== messages.length || rows.some((row, i) => {
        const m = messages[i];
        return !m || row.role !== m.role || (row.name || '') !== (m.name || '') ||
            typeof row.content !== 'string' || typeof m.content !== 'string' || row.tool_calls || m.tool_calls ||
            (inHistory(row) && row.content !== m.content);
    })) return;
    // Template extensions can substitute the surrounding preset text. Its rendered prefix
    // is checked again by the server and the entire trailing block always travels this turn.
    const start = rows.findIndex(inHistory);
    let end = rows.findLastIndex(inHistory) + 1;
    if (start < 0 || !rows.slice(start,end).every(inHistory)) return;
    // ST also labels depth-zero injections chatHistory-N. Only a system suffix
    // can be moved outside the history digest without guessing who spoke.
    while (end > start && rows[end-1].role === 'system') end--;
    if (end === start || rows[end-1].role !== 'user') return;
    let pos = chat.findLastIndex(m => m && !m.is_system);
    if (!matches(rows[end-1],chat[pos])) return;
    // Verify the whole visible chain. A mismatch disables compaction instead of
    // making a more recent question look like the oldest one.
    let compactFrom = end - 1;
    for (let i=end-2; i>=start; i--) {
        if (rows[i].role === 'system') continue;
        if (!matches(rows[i],chat[--pos])) {
            compactFrom = null;
            break;
        }
        if (rows[i].role === 'user') compactFrom = i;
    }
    return {start, end, count:rows.length, compactFrom};
}

async function digest(value) {
    const bytes=new TextEncoder().encode(JSON.stringify(value));
    const result=await crypto.subtle.digest('SHA-256',bytes);
    return Array.from(new Uint8Array(result),v=>v.toString(16).padStart(2,'0')).join('');
}

// Track the source of the active prompts, including the templates after chat
// history. A new expansion of an unchanged tail template is sent incrementally.
function activePrompts(settings, manager) {
    const {prompts=[],prompt_order=[]}=settings;
    const selected=manager?.getPromptOrderForCharacter?.(manager.activeCharacter);
    const lists=selected?.length ? [selected] : prompt_order.map(row=>row.order).filter(Array.isArray);
    const byId=new Map(prompts.map(p=>[p.identifier,p]));
    const effective=lists.length ? lists : [prompts];
    return effective.map(order=>order.filter(item=>item.enabled!==false).map(({identifier})=>{
        const p=byId.get(identifier) ?? {};
        return [identifier,p.content,p.role,p.injection_position,p.injection_depth,p.injection_order,
            p.injection_trigger,p.forbid_overrides,p.system_prompt,p.marker,p.position];
    }));
}

export async function historyRevision(ctx, messages, hint, manager) {
    const settings=ctx.chatCompletionSettings ?? {};
    const mode=ctx.extensionSettings?.keep_on_keeping_on?.obfuscation;
    const row=messages[hint.end-1];
    const obfuscation=['pinyin','mars','base64'].includes(mode) ? mode : undefined;
    // Mirror ST's names_behavior without passing the speaker's name a second time.
    const names=settings.names_behavior;
    const speaker=names===1?'field':names===2 || (names===0 && ctx.groupId!=null)?'content':'none';
    const [presetRevision,playerHash]=await Promise.all([
        digest(activePrompts(settings,manager)),
        obfuscation && row?.role==='user' && typeof row.content==='string'
            ? digest([row.role,row.name||'',row.content]) : undefined,
    ]);
    return {presetRevision,speaker,...(playerHash ? {obfuscation,playerHash} : {})};
}
