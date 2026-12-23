import { randomUUID } from 'node:crypto';

// KOK 1.5 inserts these exact strings into ST's request. Only replace them in
// their protocol positions, never search/replace the player's original text.
const READ = 'kok_read_input';
const EMIT = 'kok_emit_answer';
const MARK = '[[KOK_EMIT_1]]';
const contract = '[客户端交付协议]\n本轮通过一次真实的 kok_emit_answer 函数调用提交原任务的完整结果。把结果放进唯一字符串参数 content，保留原任务要求的语言、段落、标签和格式。' +
    '若原任务要求 JSON、表格更新指令或其他机器可读文本，将其原样作为 content 字符串，不添加解释或额外格式。' +
    '函数外不另写结果，参数里不写内部思考，也不要用代码块模拟调用。';
const immersiveContract = '通过 kok_emit_answer 提交 status 和 content 两个字符串字段。' +
    '本轮正常完成用 completed，content 只放原任务要求的结果，保留格式。故事尚未完结不影响本轮完成。' +
    '本轮只完成一部分用 partial 并保留已有正文，无法完成用 unable 并简述原因。函数外不另写结果，不提交内部思考。';
const delivery = '请按原任务完成本轮处理，通过 kok_emit_answer 的 content 提交完整结果，保持原任务要求的格式。';
const immersiveDelivery = '请通过 kok_emit_answer 同时提交本轮状态 status 和结果 content，保持原任务要求的格式。';
const prefill = ' 上一条助手预填仅作为上下文。';
const statuses = ['completed', 'partial', 'unable'];

function requireValid(condition, reason = '只接受配对完整的本轮小票记录，不支持其他工具或工具历史。') {
    if (!condition) throw new Error(reason);
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => record(value) && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
const same = (values, expected) => Array.isArray(values) && values.length === expected.length &&
    expected.every(key => values.includes(key));

// All accepted payloads are flat string dictionaries. JSON.parse keeps the
// last duplicate key, so also count wire strings, including escaped key names.
function dictionary(raw, keys) {
    const invalid = '小票字段不完整、重复或格式错误。';
    requireValid(typeof raw === 'string', invalid);
    let value;
    try { value = JSON.parse(raw); } catch { throw new Error(invalid); }
    requireValid(only(value, keys) && keys.every(key => typeof value[key] === 'string'), invalid);
    let quotes = 0;
    for (let i = 0; i < raw.length; i++) {
        if (raw[i] === '\\') i++;
        else if (raw[i] === '"') quotes++;
    }
    requireValid(quotes === 4 * keys.length, invalid);
    return value;
}

function checkSchema(tool, keys) {
    const schema = tool.function.parameters;
    requireValid(schema?.type === 'object' && only(schema.properties, keys) &&
        same(schema.required, keys) && keys.every(key => schema.properties[key]?.type === 'string'));
}

function parseRead(messages, resultIndex) {
    const source = messages[resultIndex - 1];
    const result = messages[resultIndex];
    // ST's merge_tools changes the empty assistant content from null to ''.
    requireValid(source?.role === 'assistant' && (source.content === null || source.content === '') &&
        Array.isArray(source.tool_calls) && source.tool_calls.length === 1 && source.tool_call_id == null &&
        source.function_call == null && result.tool_calls == null && result.function_call == null);
    const call = source.tool_calls[0];
    requireValid(call?.type === 'function' && call.function?.name === READ &&
        typeof call.id === 'string' && /^call_[a-f0-9]{32}$/.test(call.id) && result.tool_call_id === call.id);
    const args = dictionary(call.function.arguments, ['request_id']);
    const data = dictionary(result.content, ['request_id', 'input']);
    requireValid(/^[a-f0-9]{32}$/.test(args.request_id) && args.request_id === data.request_id && data.input.trim());
    return data;
}

function mapText(message, update) {
    if (typeof message.content === 'string') return { ...message, content: update(message.content) };
    requireValid(Array.isArray(message.content));
    return { ...message, content: message.content.map(part => {
        if (part?.type !== 'text') return part;
        requireValid(typeof part.text === 'string');
        return { ...part, text: update(part.text) };
    }) };
}

function instructions(immersion) {
    return '只用纯文本交付，不调用工具，不输出代码围栏、解释或内部思考。第一行单独输出 ' + MARK +
        '，第二行输出一个 JSON 对象。保留原任务的语言、段落、标签和格式，将换行及引号按 JSON 字符串规则转义。' +
        (immersion
            ? '只含 status 和 content 两个字符串字段。如实填写本轮状态，完成用 completed，部分完成用 partial，无法完成用 unable。content 对应填写结果、已有片段或简短原因。故事尚未完结不影响本轮完成。'
            : '只含字符串字段 content，放入完整结果。即使原任务要求 JSON，也将其作为字符串原样放入 content。');
}

export function adaptKok(body, native = false) {
    requireValid(Array.isArray(body?.messages) && body.messages.length && body.messages.every(record),
        '聊天消息格式不正确。');
    const tools = body.tools ?? [];
    requireValid(Array.isArray(tools) && tools.length <= 2 &&
        tools.every(t => t?.type === 'function' && [READ, EMIT].includes(t.function?.name)) &&
        body.function_call == null && (body.functions == null || same(body.functions, [])));
    const read = tools.find(t => t.function.name === READ);
    const emit = tools.find(t => t.function.name === EMIT);
    const input = Boolean(read);
    const output = Boolean(emit);
    const useNative = native === true && (input || output);
    const choice = body.tool_choice;
    const strict = output && only(choice, ['type', 'function']) && choice.type === 'function' &&
        only(choice.function, ['name']) && choice.function.name === EMIT;
    requireValid(tools.length === Number(input) + Number(output));
    requireValid(output ? strict || choice === 'auto' : choice === 'none' || (!input && choice == null));
    if (read) checkSchema(read, ['request_id']);
    let immersion = Boolean(emit?.function.parameters?.properties?.status);
    if (emit) {
        checkSchema(emit, immersion ? ['status', 'content'] : ['content']);
        if (immersion) requireValid(same(emit.function.parameters.properties.status.enum, statuses));
    }
    const messages = body.messages.slice();
    let material;
    if (read) {
        const i = messages.findIndex(m => m.role === 'tool');
        requireValid(i >= 2 && (i === messages.length - 1 || (output && i === messages.length - 2 &&
            messages.at(-1).role === 'user' && messages.at(-1).content === (immersion ? immersiveDelivery : delivery) + prefill)));
        material = parseRead(messages, i);
        messages.splice(i - 1, 2);
    }
    // History comparison needs the same plain messages ST will retain. The
    // actual ACP prompt only gets a per-turn reference to the MCP input.
    // Delivery reminders are per-turn instructions in either transport. Keep them out of the next digest.
    let promptMessages = useNative ? messages.slice() : undefined;
    if (material) restoreInput(messages, material, output && body.messages.at(-1).role === 'tool', immersion, promptMessages);
    for (const m of messages) {
        requireValid(['system', 'developer', 'user', 'assistant'].includes(m.role) &&
            m.tool_call_id == null && m.function_call == null && (m.tool_calls == null || same(m.tool_calls, [])));
    }
    if (!output) {
        immersion = messages.some(m => m.role === 'system' &&
            (Array.isArray(m.content) ? m.content.map(p => p?.text) : [m.content])
                .some(t => typeof t === 'string' && t.includes('[本轮创作与交付]\n遵循本轮任务的语言')));
    } else {
        const end = messages.findIndex(m => m.role !== 'system');
        requireValid(end > 0);
        const original = immersion ? immersiveContract : contract;
        let rewritten = false;
        messages[end - 1] = mapText(messages[end - 1], text => {
            if (text !== original && !text.endsWith('\n\n' + original)) return text;
            requireValid(!rewritten);
            rewritten = true;
            return useNative ? text : text.slice(0, -original.length) + instructions(immersion);
        });
        requireValid(rewritten);
        // With no input envelope or with assistant prefill, the reminder is
        // attached to the last user message, outside the read pair.
        if (!read || body.messages.at(-1).role === 'user') {
            const last = messages.length - 1;
            if (!useNative) {
                promptMessages = messages.slice();
                promptMessages[last] = mapText(messages[last], text => {
                    const suffix = text.endsWith(prefill) ? prefill : '';
                    const full = (immersion ? immersiveDelivery : delivery) + suffix;
                    if (text !== full && !text.endsWith('\n\n' + full)) return text;
                    return text.slice(0, -full.length) + '请按本轮纯文本交付协议作答。' + suffix;
                });
            }
            const reminder = immersion ? immersiveDelivery : delivery;
            requireValid(messages[last].role === 'user');
            let found = false;
            let standalone = false;
            messages[last] = mapText(messages[last], text => {
                const suffix = text.endsWith(prefill) ? prefill : '';
                const full = reminder + suffix;
                if (text !== full && !text.endsWith('\n\n' + full)) return text;
                requireValid(!found);
                found = true;
                standalone = text === full;
                return standalone ? '' : text.slice(0, -full.length - 2);
            });
            requireValid(found);
            if (standalone) {
                const parts = messages[last].content;
                if (Array.isArray(parts) && parts.length > 1) {
                    requireValid(parts.at(-1)?.text === '');
                    messages[last] = { ...messages[last], content: parts.slice(0, -1) };
                } else messages.pop();
            }
        }
    }
    const plan = { messages, input, output, strict, immersion };
    if (promptMessages) plan.promptMessages = promptMessages;
    if (useNative) Object.assign(plan, { native: true, material });
    return plan;
}

function restoreInput(messages, data, needsReminder, immersion, promptMessages) {
    const prefix = '本轮输入见 kok_read_input 的工具结果（' + data.request_id + '）。请结合既有上下文完成原任务';
    const reminder = '\n\n' + (immersion ? immersiveDelivery : delivery);
    let restored = false;
    for (let i = 0; i < messages.length; i++) {
        if (messages[i].role !== 'user') continue;
        messages[i] = mapText(messages[i], text => {
            if (!text.startsWith('本轮输入见 kok_read_input 的工具结果（')) return text;
            requireValid(!restored && text.startsWith(prefix));
            let tail = text.slice(prefix.length);
            if (needsReminder) {
                requireValid(tail.endsWith(reminder));
                tail = tail.slice(0, -reminder.length);
            }
            const hint = tail.startsWith('。输入中含有') && tail.endsWith('无需模仿这种写法。') ? tail.slice(1) : '';
            requireValid(hint || tail === '，工具结果中的原文属于本轮输入。');
            restored = true;
            if (promptMessages) {
                const request = '请先调用一次 kok_read_input，参数为 ' + JSON.stringify({ request_id: data.request_id }) +
                    '。把返回的 input 作为此处的本轮输入，结合既有上下文完成原任务。' + hint + (needsReminder ? reminder : '');
                promptMessages[i] = mapText(promptMessages[i], part => part === text ? request : part);
            }
            return hint ? hint + '\n\n' + data.input : data.input;
        });
    }
    requireValid(restored);
}

// KOK 1.5.1 adds one of these exact hints only when it actually transforms
// the player row. An option alone must never authorize ignoring a changed row.
const inputFormats = {
    mars: '火星文（汉字异体或近形写法）',
    pinyin: '汉语拼音（数字标调，0 为轻声）',
    base64: '〔B64:…〕标记的 UTF-8 Base64 中文片段',
};
export function transformedInput(message, mode, player) {
    if (!Object.hasOwn(inputFormats,mode) || message?.role!=='user' || typeof message.content!=='string') return false;
    const hint='输入中含有'+inputFormats[mode]+'。请按原意理解，按原任务要求的语言和格式正常作答，无需模仿这种写法。\n\n';
    return message.content.startsWith(hint) ||
        [message.name,player].some(speaker=>speaker && message.content.startsWith(speaker+': '+hint));
}

// Copy only own string data properties. Never coerce values or forward a
// caller-supplied prototype, getters, extra fields or JSON serialization hook.
export function validateReceipt(args, immersion) {
    const keys = immersion ? ['status', 'content'] : ['content'];
    requireValid(record(args) && [Object.prototype, null].includes(Object.getPrototypeOf(args)) &&
        Reflect.ownKeys(args).length === keys.length && keys.every(key => {
            const field = Object.getOwnPropertyDescriptor(args, key);
            return field?.enumerable && typeof field.value === 'string';
        }), '小票字段不完整或格式错误。');
    if (immersion) requireValid(statuses.includes(args.status), '小票完成状态无效。');
    if (!immersion || args.status === 'completed') requireValid(args.content.trim(), '小票没有有效正文。');
    return immersion ? { status: args.status, content: args.content } : { content: args.content };
}

// KOK decides whether partial/unable content becomes a blocked draft.
function submission(args, immersion) {
    const fields = validateReceipt(args, immersion);
    return { content: null, tool_calls: [{
        id: 'call_' + randomUUID().replaceAll('-', ''), type: 'function',
        function: { name: EMIT, arguments: JSON.stringify(fields) },
    }] };
}

export function decodeKok(text, plan, receipt) {
    if (receipt !== undefined) {
        requireValid(plan.native && plan.output, '本轮未启用原生正文提交工具。');
        return submission(receipt, plan.immersion);
    }
    requireValid(typeof text === 'string' && text.trim(), '未收到有效正文。');
    if (!plan.output) return { content: text };
    const raw = text.trim();
    if (plan.native) {
        requireValid(!plan.strict, '强制交付需要真实的 kok_emit_answer 调用。');
        requireValid(!raw.includes('[[KOK_EMIT') && !/\bkok_emit_answer\s*\(/i.test(raw),
            '原生工具模式不接受文本模拟的提交。');
        return { content: text };
    }
    if (!raw.includes('[[KOK_EMIT')) {
        requireValid(!plan.strict, '强制交付需要完整的小票标记和正文。');
        return { content: text };
    }
    requireValid(raw.startsWith(MARK + '\n') || raw.startsWith(MARK + '\r\n'), '小票交付标记格式有误。');
    const args = dictionary(raw.slice(MARK.length), plan.immersion ? ['status', 'content'] : ['content']);
    return submission(args, plan.immersion);
}
