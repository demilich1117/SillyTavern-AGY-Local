import { isUtf8 } from 'node:buffer';

function unsupported() {
    throw new Error('无法安全修改 config.yaml。请检查 UTF-8 编码与重复的 enableServerPlugins 设置。若使用复杂格式，请按 README 手动安装。');
}

// Only edit the simple block mappings used by SillyTavern. Do not reserialize
// the rest of the file, or include any configuration values in diagnostics.
export function enableServerPlugins(bytes) {
    if (!Buffer.isBuffer(bytes) || !isUtf8(bytes)) unsupported();
    const text = bytes.toString('utf8');
    const body = text.replace(/^\uFEFF/, '');
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u0085\u2028\u2029\uFEFF]|\r(?!\n)/.test(body)) unsupported();

    const roots = new Set();
    const lines = body.split(/(?<=\n)/);
    let nested = false;
    let change = -1;
    for (const [index, raw] of lines.entries()) {
        const line = raw.replace(/\r?\n$/, '').replace(/[ \t]+$/, '');
        if (!line || /^[ \t]*#/.test(line)) continue;
        const row = /^( *)(?:([A-Za-z_][\w.-]*)[ \t]*:|-)(?=$|[ \t])[ \t]*(.*)$/.exec(line);
        if (!row) unsupported();
        const [, indent, key, value] = row;
        if (indent) {
            if (!nested || key === 'enableServerPlugins') unsupported();
        } else {
            if (!key || roots.has(key)) unsupported();
            roots.add(key);
            nested = !value || value.startsWith('#');
        }
        if (key === 'enableServerPlugins') {
            if (!/^(?:true|false)(?:[ \t]+#.*)?$/.test(value)) unsupported();
            if (value.startsWith('false')) change = index;
            continue;
        }
        // Reject ambiguous aliases, multiline values and embedded plugin keys.
        if (/^[|>!&*]|enableServerPlugins['"]?[ \t]*:/.test(value.replace(/(?:^|[ \t])#.*/, ''))) unsupported();
        if (/^['"\[{]/.test(value) &&
            !/^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|\[.*\]|\{.*\})(?:[ \t]+#.*)?$/.test(value)) unsupported();
    }

    if (!roots.size) unsupported();
    if (change !== -1) {
        lines[change] = lines[change].replace('false', 'true');
        return Buffer.from(text.slice(0, text.length - body.length) + lines.join(''));
    }
    if (roots.has('enableServerPlugins')) return bytes;
    const newline = body.match(/\r?\n/)?.[0] ?? '\r\n';
    const setting = 'enableServerPlugins: true';
    return Buffer.from(text + (text.endsWith('\n') ? setting + newline : newline + setting));
}
