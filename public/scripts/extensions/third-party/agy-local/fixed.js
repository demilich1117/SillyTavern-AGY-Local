import {activePrompts,historyBounds,flatten,digest} from './history.js';

// Only complete, enabled, literal preset entries after chat history qualify.
// Exclude known format controls and structural markup. Repeated renderings
// alone cannot establish that a macro or a temporary injection is static.
const control=/格式|排版|状态栏|摘要|总结|预填|思维链|代码块|变量更新|正则|输出要求|必须输出|输出示例|(?:^|\n)\s*输出|format|schema|prefill|json|yaml|xml|tool_call|KOK_|<%|%>|\{\{|\}\}|<\||\|>|~~~|\x60\x60\x60/im;

function eligible(text) {
    if (text.length<160 || text.length>16000 || control.test(text) || text.startsWith('<') || text.endsWith('>')) return false;
    const stack=[];
    for (const [,close,tag] of text.matchAll(/<(\/?)([\w.:\u4e00-\u9fff-]+)[^>\n]*>/gu)) {
        if (!close) stack.push(tag);
        else if (stack.pop()!==tag) return false;
    }
    return !stack.length;
}

function locate(rows,text) {
    let found;
    for (let i=0;i<rows.length;i++) {
        const row=rows[i], at=row.content.indexOf(text);
        if (at<0) continue;
        const end=at+text.length;
        if (found || row.name || row.role!=='system' || row.content.lastIndexOf(text)!==at ||
            (at && row.content[at-1]!=='\n') || (end!==row.content.length && row.content[end]!=='\n')) return;
        found={row:i,at,end};
    }
    return found;
}

// Offsets relative to the tail survive any additional verified leading slots.
// Neither prompt names nor a duplicate of the preset travels in this hint.
export async function fixedHints(ctx,request,manager,hint) {
    const {messages,settings,processing,type}=request;
    if (settings.fixedReuse!==true || settings.reuseMode!=='dynamic' || !hint?.long ||
        processing==='single' || request.tools?.length || hint.obfuscation) return;
    const config=ctx.chatCompletionSettings;
    const actor=ctx.characters?.[ctx.characterId], card=actor?.data;
    const profile=await digest([ctx.groupId,actor?.avatar??ctx.characterId,card?.name,card?.description,
        card?.personality,card?.scenario,card?.system_prompt,card?.post_history_instructions,
        config?.preset_settings_openai,hint.presetRevision]);
    const empty={profile,spans:[]};
    const bounds=historyBounds(manager?.messages,messages,ctx.chat,type);
    if (!bounds || bounds.count-bounds.end!==hint.count-hint.end || bounds.end===bounds.count || !config) return empty;
    const orders=activePrompts(config,manager);
    if (orders.length!==1) return empty;
    const order=orders[0], history=order.findIndex(([id])=>id==='chatHistory');
    if (history<0) return empty;
    const names=new Map((config.prompts??[]).map(p=>[p.identifier,p.name]));
    const source=flatten(manager.messages).slice(bounds.end);
    const tail=messages.slice(bounds.end);
    const spans=[];
    for(let slot=history+1;slot<order.length && spans.length<24;slot++){
        const [id,text,role,position,,,trigger,,system,marker]=order[slot];
        if (!id || role!=='system' || position || system || marker || trigger?.length ||
            typeof text!=='string' || control.test(names.get(id)??'')) continue;
        const literal=text.trim();
        if (!eligible(literal)) continue;
        const raw=locate(source,literal), live=locate(tail,literal);
        if (!raw || !live || raw.row!==live.row) continue;
        const last=spans.at(-1);
        if (last && (live.row<last.row || (live.row===last.row && live.at<last.end))) return empty;
        spans.push({slot,...live});
    }
    return {profile,spans};
}
