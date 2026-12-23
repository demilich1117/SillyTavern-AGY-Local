import { existsSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Only absent checkouts or an uninstalled host are optional. Import errors must fail the tests.
const kok = new URL('../../../../SillyTavern-Keep-on-Keeping-on/', import.meta.url);
const st = new URL('../../../../../SillyTavern/', import.meta.url);
export const skipKok = existsSync(kok) ? false : '缺少相邻的 SillyTavern-Keep-on-Keeping-on 源码';
export const skipHost = existsSync(new URL('node_modules/', st)) ? false : '缺少相邻的 SillyTavern 源码或依赖';
export const kokTest = (name, fn) => test(name, { skip: skipKok }, fn);

const loadKok = file => skipKok ? {} : import(new URL(file, kok));
export const { prepare, inspectRequest, findPlayerInput, extractContent } = await loadKok('envelope.js');
export const { unwrapResponse } = await loadKok('response.js');
export const { BlockedReply } = await loadKok('immersion.js');
export const { loadObfuscator } = await loadKok('obfuscation.js');
// Independent transport tests still run against the AGY interceptor without a KOK layer.
export const wrapFetch = skipKok ? intercept => intercept : (await loadKok('transport.js')).wrapFetch;

// Use only the distribution defaults. Never start ST or load a user's config.
export async function loadHost() {
    if (skipHost) return;
    const { setConfigFilePath } = await import(new URL('src/util.js', st));
    setConfigFilePath(fileURLToPath(new URL('default/config.yaml', st)));
    const { getPromptNames, postProcessPrompt } = await import(new URL('src/prompt-converters.js', st));
    return (messages, body) => {
        const names = getPromptNames({ body: { char_name: body.actor, user_name: body.player, group_names: body.groups } });
        return postProcessPrompt(messages, body.processing, names);
    };
}
