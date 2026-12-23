import { AcpDriver, findExecutable, childEnv } from './driver.mjs';
import { Conversation, UserError } from './conversation.mjs';
import { openLearning } from './learning.mjs';
import { AuxiliaryQueue } from './auxiliary.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { sumUsage } from './capacity.mjs';

export const info = {
    id: 'agy-local', name: 'AGY 本机对话', description: 'Personal SillyTavern ACP client with KOK 1.5.1 support',
};

const toolErrors = new Map([
    ['disconnected','KOK 中继已断开，本轮已停止。'],
    ['wrong_id','KOK 输入编号不匹配，本轮已停止。'],
    ['order','KOK 需要先读取输入再提交，本轮已停止。'],
    ['duplicate','KOK 工具被重复调用，本轮已停止。'],
    ['schema','KOK 提交字段不符合要求，本轮已停止。'],
    ['tool','本轮未启用该 KOK 工具，已停止。'],
]);
const errors = {
    ACP_SPAWN: '找不到或无法启动 AGY。请在 PowerShell 中确认 agy --version 能显示版本号，再重启酒馆。',
    ACP_EXECUTABLE: '请将 AGY_LOCAL_EXECUTABLE 设为本机 agy.exe 的完整路径，或删除该变量后重启酒馆。',
    ACP_AUTH_REQUIRED: '请先在本机终端使用 agy login，再重新连接。',
    ACP_TIMEOUT: 'AGY 响应超时，已停止，未重试。',
    ACP_CANCELLED: '本轮已取消。',
    ACP_MODEL: '模型不可用，请重新连接并选择列表中的模型。',
    ACP_SESSION_LOST: '会话已断开，请手动重新发送。',
    ACP_MAX_TOKENS: '输出达到上限，没有交付完整回复。',
    ACP_REFUSAL: 'AGY 拒绝了本次请求。',
    ACP_RPC: 'AGY 未接受请求，请检查本机登录、模型权限和额度。',
    ACP_EMPTY: 'AGY 没有返回正文。',
    ACP_KOK_SETUP: 'AGY 未载入本轮 KOK 工具。请检查 CLI 版本，或手动选用文字兼容模式。',
    ACP_KOK_READ: 'AGY 未实际读取本轮 KOK 输入，已停止交付。可手动选择文字兼容模式。',
    ACP_KOK_INVALID: 'KOK 工具调用不符合本轮编号、顺序或格式，已停止交付。',
    ACP_EXIT: 'AGY 进程已退出，请重新连接。',
};

export function localOnly(req) {
    const h = req.headers;
    const ip = req.socket?.remoteAddress;
    if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(ip)) return false;
    if (h.forwarded || Object.keys(h).some(k => k.startsWith('x-forwarded-'))) return false;
    if (req.user?.profile?.handle !== 'default-user' || h['x-agy-local'] !== '1') return false;
    if (h['sec-fetch-site'] && h['sec-fetch-site'] !== 'same-origin') return false;
    if (!/^application\/json(?:;|$)/i.test(h['content-type'] ?? '')) return false;
    try {
        const url = new URL(h.origin);
        return ['http:', 'https:'].includes(url.protocol) && url.origin === h.origin &&
            url.host === h.host && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    } catch { return false; }
}

export function parseQuota(text) {
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
        const [pool, period, pct, reset] = line.split('\t').map(s => s.trim());
        if (!/^[a-z][\w .+/-]{0,65}$/i.test(pool) || !/^\d+(\.\d+)?%$/.test(pct) || parseFloat(pct)>100) continue;
        const window = /weekly/i.test(period) ? '每周' : /five.hour/i.test(period) ? '5 小时' : '';
        if (window) rows.push({pool, window, pct, reset: Date.parse(reset)>0 ? Date.parse(reset) : null});
    }
    return rows;
}

let lastQuota;
async function quota(signal) {
    if (lastQuota && Date.now() - lastQuota.at < 30_000) return lastQuota;
    const exe = findExecutable();
    try {
        const {stdout} = await promisify(execFile)(exe, ['usage', '--output-format', 'text'], {
            cwd:tmpdir(), env:childEnv(exe), shell:false, windowsHide:true, timeout:30000, maxBuffer:262144, signal,
        });
        const rows = parseQuota(stdout);
        if (rows.length) return lastQuota = { at: Date.now(), rows };
    } catch {}
    throw new UserError('本机未返回可识别的配额，请在终端运行 agy usage 查看。', 502);
}

export function mount(router, conversation, queryQuota = quota,
    auxiliary = conversation.driver && new AuxiliaryQueue(conversation.driver, () => conversation.busy)) {
    function route(path, handle) {
        router.post(path, async (req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            if (!localOnly(req)) return res.status(403).json({error:'仅允许本机默认用户在酒馆页面操作。'});
            if (!req.body || typeof req.body !== 'object' || Buffer.byteLength(JSON.stringify(req.body)) > 2_000_000) {
                return res.status(413).json({error:'请求过大，请缩短上下文。'});
            }
            const ctrl = new AbortController();
            const stop = () => { if (!res.writableEnded) ctrl.abort(); };
            res.once('close', stop);
            const emit = frame => {
                if (res.destroyed || res.writableEnded) return;
                if (!res.headersSent) {
                    res.setHeader('Content-Type','application/x-ndjson; charset=utf-8');
                    res.setHeader('Cache-Control','no-store, no-transform');
                    res.setHeader('X-Content-Type-Options','nosniff');
                }
                res.write(JSON.stringify(frame) + '\n');
                res.flush?.();
            };
            try {
                const data = await handle(req.body, ctrl.signal, emit);
                if (!res.destroyed && !res.writableEnded) {
                    if (data === undefined) res.end();
                    else res.json(data);
                }
            } catch (err) {
                if (res.destroyed || res.writableEnded) return;
                const user = err instanceof UserError;
                const toolError = err.code?.startsWith?.('ACP_KOK_') && toolErrors.get(err.reason);
                const error = user ? err.message : toolError || (Object.hasOwn(errors,err.code) ? errors[err.code] : '本轮 AGY 会话未正常完成，请重新连接。');
                const detail = {error};
                if (err.metrics) detail.metrics=err.metrics;
                if (err.usage) detail.usage=sumUsage(undefined,err.usage);
                if (!res.headersSent) res.status(user ? err.status : 502).json(detail);
                else { emit({event:'error', ...detail}); res.end(); }
            } finally { res.off('close', stop); }
        });
    }
    route('/models', async (_, signal) => ({models: await conversation.models(signal)}));
    route('/quota', (_, signal) => queryQuota(signal));
    route('/learning', () => conversation.learningStatus());
    route('/forget', () => conversation.forget());
    route('/reset', () => conversation.exclusive(async () => { await conversation.reset(); return {ok:true}; }));
    route('/turn', (body, signal, emit) => conversation.run(body, signal, emit));
    if (auxiliary) route('/aux', (body, signal, emit) => auxiliary.run(body, signal, emit));
    return auxiliary;
}

let driver, conversation, auxiliary;
export async function init(router) {
    // Use the host's own role/merge rules after decoding the local KOK envelope.
    const {getPromptNames, postProcessPrompt} = await import('../../src/prompt-converters.js');
    const {getUserDirectories} = await import('../../src/users.js');
    const learning = await openLearning(getUserDirectories('default-user').root);
    driver = new AcpDriver();
    conversation = new Conversation(driver, undefined, (messages, body) => {
        const names = getPromptNames({body:{char_name:body.actor, user_name:body.player, group_names:body.groups}});
        return postProcessPrompt(messages, body.processing, names);
    }, learning);
    auxiliary = mount(router, conversation);
}
export async function exit() {
    clearTimeout(conversation?.timer);
    await auxiliary?.dispose();
    await driver?.dispose();
    await conversation?.learning?.pending?.catch(()=>{});
}
