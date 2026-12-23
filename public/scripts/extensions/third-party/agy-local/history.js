// Match the host's Message objects to the final chat array before KOK rewrites it.
// Only offsets, mode flags and digests travel as history hints.
const clean = text => text.replace(/\r/g,'').trim();
export const flatten = root => root?.collection?.flatMap(item => item?.collection ?? [item])
    .filter(row => row?.content || row?.tool_calls) ?? [];
const inHistory = row => /^chatHistory-\d+$/.test(row.identifier);
function matches(row, chat) {
    if (!chat || chat.is_system || typeof chat.mes !== 'string' ||
        row.role !== (chat.is_user ? 'user' : 'assistant') || typeof row.content !== 'string') return false;
    const actual = clean(row.content), expected = clean(chat.mes);
    return Boolean(expected) && (actual === expected || Boolean(chat.name && actual === chat.name + ': ' + expected));
}

export function historyBounds(root, messages, chat, type = 'normal') {
    if (!Array.isArray(root?.collection) || !Array.isArray(messages) || !Array.isArray(chat)) return;
    const rows = flatten(root);
    if (!rows.length || rows.length !== messages.length || rows.some((row, i) => {
        const m = messages[i];
        return !m || row.role !== m.role || (row.name || '') !== (m.name || '') ||
            typeof row.content !== 'string' || typeof m.content !== 'string' || row.tool_calls || m.tool_calls;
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
    // Swipe removes the candidate from the outgoing messages, not from ctx.chat.
    if (type === 'swipe' && chat[pos]?.is_user === false) {
        do { pos--; } while (pos >= 0 && (!chat[pos] || chat[pos].is_system));
    }
    if (!matches(rows[end-1],chat[pos]) || rows[end-1].content!==messages[end-1].content) return;
    // Verify the whole visible chain. A mismatch disables compaction instead of
    // making a more recent question look like the oldest one.
    let compactFrom = end - 1;
    for (let i=end-2; i>=start; i--) {
        if (messages[i].content!==rows[i].content) {
            compactFrom=null;
            break;
        }
        if (rows[i].role === 'system') continue;
        if (!matches(rows[i],chat[--pos])) {
            compactFrom = null;
            break;
        }
        if (rows[i].role === 'user') compactFrom = i;
    }
    return {start, end, count:rows.length, compactFrom};
}

export async function digest(value) {
    const bytes=new TextEncoder().encode(JSON.stringify(value));
    const result=await crypto.subtle.digest('SHA-256',bytes);
    return Array.from(new Uint8Array(result),v=>v.toString(16).padStart(2,'0')).join('');
}

const saved = m => [m.is_user,m.name??'',m.mes,m.swipe_id??0];
// Bind one completed generation to the assistant message ST actually stored,
// after reasoning extraction and save-time extension processing. No chat copy.
export function savedReply(chat, turn) {
    const reply=chat?.findLast(m=>m && !m.is_system);
    if (!turn || !reply || reply.is_user || typeof reply.mes!=='string' || !reply.mes.trim()) return;
    return {turn,signature:digest(saved(reply)).catch(()=>undefined)};
}

// A template can change the number of system rows after the manager has run.
// In long-play modes only, recover an exact player anchor. Never use a
// recovered boundary for compaction or as a KOK input selector.
function projectedBounds(messages,chat) {
    if (!messages.every(m=>m && typeof m.content==='string' && !m.tool_calls)) return;
    const end=messages.findLastIndex(m=>m.role==='user')+1;
    if (!end || !matches(messages[end-1],chat.at(-1))) return;
    let start=end-1, pos=chat.length-2;
    for (let i=start-1;i>=0 && pos>=0;i--) {
        const m=messages[i], source=chat[pos];
        if (m.role==='system') continue;
        if (source.is_user ? !matches(m,source) : m.role!=='assistant') return;
        start=i;
        pos--;
    }
    if (chat.length>1 && start===end-1) return;
    return {start,end,count:messages.length,compactFrom:null};
}

// Capture the *available* book entries before ST selects keywords or EJS
// rewrites them. Only the resulting per-turn digest remains in the browser.
export async function loreRevision(data) {
    const books=['globalLore','characterLore','chatLore','personaLore'].map(key=>data?.[key]);
    if (!books.every(Array.isArray)) return;
    const candidates=books.map(entries=>entries.filter(e=>e && !e.disable && [0,1].includes(e.position))
        .map(e=>[e.world,e.uid,e.position,e.order,e.constant,e.key,e.keysecondary,e.content]));
    if (candidates.some(entries=>entries.length)) return digest(candidates);
}

// ST squashes consecutive system messages in place, retaining only the first
// identifier. Use the original preset and book sources to identify that slot.
// The server still compares the rendered value and resends it in full on change.
function mergedWorldPrompts(ctx, manager, row, index, lore) {
    const settings=ctx.chatCompletionSettings;
    if (index!==0 || settings?.squash_system_messages!==true || row.name || !row.identifier ||
        !/^[a-f0-9]{64}$/.test(lore??'') || ['newMainChat','newChat','groupNudge'].includes(row.identifier)) return;
    const orders=activePrompts(settings,manager);
    if (orders.length!==1) return;
    const order=orders[0];
    const start=order.findIndex(([id])=>id===row.identifier), end=order.findIndex(([id])=>id==='chatHistory');
    if (start<0 || end<=start) return;
    const group=order.slice(start,end);
    if (group.some(([id])=>id==='worldInfoBefore' || id==='worldInfoAfter')) return group;
}

function worldSlotId(ctx, row, lore) {
    const settings=ctx.chatCompletionSettings;
    const card=ctx.characters?.[ctx.characterId]?.data;
    return digest(['merged-world',row.identifier,lore,settings.wi_format,settings.scenario_format,
        settings.personality_format,card?.description,card?.personality,card?.scenario,card?.system_prompt,
        card?.post_history_instructions,ctx.powerUserSettings?.persona_description]);
}

export async function longHistory(ctx, messages, type, mode, manager, receipt, hint, lore) {
    if (!['memory','dynamic'].includes(mode) || !['normal','regenerate','swipe'].includes(type) ||
        !Array.isArray(ctx.chat) || !Array.isArray(messages)) return;
    const chat=ctx.chat.filter(m=>m && !m.is_system);
    if (type==='swipe' && chat.at(-1)?.is_user===false) chat.pop();
    if (!chat.at(-1)?.is_user) return;
    const aligned=Boolean(hint);
    hint ??= projectedBounds(messages,chat);
    if (!hint || !matches(messages[hint.end-1],chat.at(-1))) return;
    const original=chat.map(saved);
    const [through,before,answer,expected]=await Promise.all([
        digest(original),digest(original.slice(0,-2)),digest(original.at(-2)??null),receipt?.signature,
    ]);
    const long={through,before};
    if (expected && answer===expected && chat.at(-2)?.is_user===false) long.previous=receipt.turn;
    if (mode==='dynamic' && aligned) {
        const source=flatten(manager?.messages);
        // Unaligned rows must never inherit a different slot's template ID.
        const templates={};
        for (let i=0;i<hint.start;i++) {
            const row=source[i], m=messages[i];
            if (row?.role!==m.role || (row.name||'')!==(m.name||'')) break;
            if (m.role!=='system' || typeof row.content!=='string') continue;
            const standalone=ctx.chatCompletionSettings?.squash_system_messages===false &&
                ['worldInfoBefore','worldInfoAfter'].includes(row.identifier) && /^[a-f0-9]{64}$/.test(lore??'');
            if (standalone || mergedWorldPrompts(ctx,manager,row,i,lore)) {
                templates[i]=await worldSlotId(ctx,row,lore);
                (long.worldSlots??=[]).push(i);
            }
            else if (/<%[\s\S]*?%>/.test(row.content)) templates[i]=await digest([row.identifier,row.content]);
        }
        if (Object.keys(templates).length) long.templates=templates;
    }
    return {...hint,...await historyRevision(ctx,messages,hint,manager),long};
}

// Use a whole literal preset entry as the boundary between two independently
// replaceable system sections. Never guess from punctuation or a text diff.
function literalBoundary(text, literal) {
    const at=text.indexOf(literal);
    const end=at+literal.length;
    if (at<0 || text.lastIndexOf(literal)!==at) return -1;
    return (at===0 || text[at-1]==='\n') && (end===text.length || text[end]==='\n') ? end : -1;
}

// ST normalizes CRLF in some card fields. Compare on LF, then slice the
// untouched rendered row, never the normalized text.
function originalOffset(text, at) {
    for (let pos=text.indexOf('\r\n');pos>=0 && pos<at;pos=text.indexOf('\r\n',pos+2)) at++;
    return at;
}

// Isolate the two world slots between whole preset entries. A character
// description marker is useful only when the unexpanded card text itself
// occurs exactly once on both sides of template rendering.
function worldBoundaries(ctx, group, before, after, source, rendered) {
    if (before<0) return;
    const input=source.replace(/\r\n/g,'\n'), output=rendered.replace(/\r\n/g,'\n');
    const anchors=[];
    for (let i=0;i<group.length;i++) {
        const [id,content,role,position,,,triggers,,,marker]=group[i];
        if (i===before || i===after || !id || role!=='system' || position || triggers?.length) continue;
        const raw=id==='charDescription' ? ctx.characters?.[ctx.characterId]?.data?.description : !marker && content;
        if (typeof raw!=='string') continue;
        const literal=raw.trim().replace(/\r\n/g,'\n');
        if (literal.length<32 || /<%|\{\{/.test(literal)) continue;
        const original=literalBoundary(input,literal), end=literalBoundary(output,literal);
        if (original<0 || end<0) continue;
        const start=end-literal.length, prior=anchors.at(-1);
        if (prior && (prior.original>original-literal.length || prior.end>start)) return;
        anchors.push({id,i,original,start,end});
    }
    const left=anchors.findLast(a=>a.i<before), right=anchors.find(a=>a.i>after);
    const middle=anchors.filter(a=>a.i>before && a.i<after);
    if (!middle.length) return;
    // Adjacent anchors keep a slot even when no book entry is active. This
    // lets a later empty value explicitly clear the previous generation.
    const edges=[];
    if (left) edges.push([left,'end'],[middle[0],'start']);
    edges.push([middle.at(-1),'end']);
    if (right) edges.push([right,'start']);
    return {
        id:edges.map(([a,side])=>[a.id,side]),
        cuts:edges.map(([a,side])=>originalOffset(rendered,a[side])),
    };
}

// Work on the final, unwrapped request only. The host chat, the preset and KOK
// envelopes keep their original order and offsets. Rejoin is lossless.
export async function renderedHistory(ctx, request, manager, receipt, lore) {
    const {messages,type,settings}=request;
    const bounds=historyBounds(manager?.messages,messages,ctx.chat,type);
    const hint=await longHistory(ctx,messages,type,settings.reuseMode,manager,receipt,bounds,lore);
    const result={messages,historyHint:hint};
    if (!bounds || !hint?.long?.worldSlots?.includes(0) || request.processing==='single' ||
        request.tools?.length || messages.length>=8192) return result;
    const source=flatten(manager.messages)[0];
    const group=mergedWorldPrompts(ctx,manager,source,0,lore);
    if (!group || source.role!=='system') return result;
    const after=group.findIndex(([id])=>id==='worldInfoAfter');
    const before=group.findIndex(([id])=>id==='worldInfoBefore');
    if (after<=before+1) return result;
    const first=messages[0];
    let split=settings.fixedReuse===true && settings.reuseMode==='dynamic' &&
        worldBoundaries(ctx,group,before,after,source.content,first.content);
    for (let j=after-1;!split && j>before;j--) {
        const [id,content,role,position]=group[j];
        if (role!=='system' || position || typeof content!=='string') continue;
        const literal=content.trim();
        if (literal.length<32 || /<%|\{\{/.test(literal) || literalBoundary(source.content,literal)<0) continue;
        const at=literalBoundary(first.content,literal);
        // An inactive worldInfoAfter can leave the second slot empty. Keep
        // its position so a later activation or removal uses the same label.
        if (at<0) continue;
        split={id,cuts:[at]};
    }
    if (!split || messages.length+split.cuts.length>8192) return result;
    const shift=split.cuts.length, templates={}, slot=hint.long.templates[0];
    for (const [index,value] of Object.entries(hint.long.templates)) {
        if (index!=='0') templates[Number(index)+shift]=value;
    }
    const ends=[...split.cuts,first.content.length];
    const sections=ends.map((end,i)=>({...first,content:first.content.slice(ends[i-1]??0,end)}));
    const worldSlots=sections.map((_,i)=>i);
    const ids=await Promise.all(worldSlots.map(i=>digest([slot,split.id,i])));
    ids.forEach((value,i)=>templates[i]=value);
    return {messages:[...sections,...messages.slice(1)],historyHint:{...hint,start:hint.start+shift,
        end:hint.end+shift,count:messages.length+shift,compactFrom:hint.compactFrom===null ? null : hint.compactFrom+shift,
        long:{...hint.long,templates,worldSlots}}};
}

// Track the source of the active prompts, including the templates after chat
// history. A new expansion of an unchanged tail template is sent incrementally.
export function activePrompts(settings, manager) {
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
