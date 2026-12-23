import test from 'node:test';
import assert from 'node:assert/strict';
import { enableServerPlugins } from '../installer/config.mjs';

test('配置修改仅替换顶层的 false，保留 BOM、注释、空格、混合换行和原始输入', () => {
    const before = '\uFEFF# enableServerPlugins: false\r\nport: 8000\n' +
        'enableServerPluginsAutoUpdate: false\r\nenableServerPlugins \t:  false  # false 保留\n' +
        'whitelist:\r\n  - ::1\r\n  - 127.0.0.1\r\nbasicAuthUser:\n  password: "abc # def"';
    const input = Buffer.from(before);
    const output = enableServerPlugins(input);
    assert.deepEqual(output, Buffer.from(before.replace('false  #', 'true  #')));
    assert.equal(input.toString(), before);
    assert.strictEqual(enableServerPlugins(output), output);
});

test('已启用时原样返回，缺失时只追加一条设置并保持换行习惯', () => {
    const ready = Buffer.from('\uFEFFenableServerPlugins: true # false\r\n');
    assert.strictEqual(enableServerPlugins(ready), ready);
    for (const [original, append] of [
        ['port: 8000', '\r\nenableServerPlugins: true'],
        ['# enableServerPlugins: false\nlisten: false\n', 'enableServerPlugins: true\n'],
        ['listen: false\r\n# 配置结束', '\r\nenableServerPlugins: true'],
        ["\uFEFFthumbnails:\r\n  dimensions: { 'bg': [160, 90] }\r\n", 'enableServerPlugins: true\r\n'],
    ]) {
        const result = enableServerPlugins(Buffer.from(original));
        assert.deepEqual(result, Buffer.from(original + append));
        assert.strictEqual(enableServerPlugins(result), result);
    }
});

test('遇到重复、嵌套、歧义结构和异常编码时停止，错误不包含原文', () => {
    const flag = 'enableServerPlugins: false';
    for (const input of [
        '', '   \n# 空文件', '  ' + flag, 'bad input', '\uFEFF\uFEFF' + flag,
        flag + '\n' + flag, 'enableServerPlugins: true\n' + flag, 'group:\n  ' + flag,
        'group: { ' + flag + ' }', 'group:\n  - ' + flag, '"enableServerPlugins": false',
        'enableServerPlugins: "false"', 'enableServerPlugins: 1', 'enableServerPlugins: false#oops',
        'enableServerPlugins:', 'enableServerPlugins: secret-value', flag + '\n  nested: true',
        'message: >\n  ' + flag, 'message: "unclosed\n' + flag, 'x: [\n' + flag, 'x: &ref true',
        '---\n' + flag, flag + '\n---\nport: 8000', flag + '\n...', flag + '\rport: 8000',
        Buffer.from(flag, 'utf16le'), Buffer.from([0xC0, 0x80]),
    ]) {
        assert.throws(() => enableServerPlugins(Buffer.from(input)), error =>
            error.message.includes('config.yaml') && !error.message.includes('secret-value'));
    }
});
