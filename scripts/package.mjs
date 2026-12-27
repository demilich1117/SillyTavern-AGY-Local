import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as zlib from 'node:zlib';
import { payload } from '../installer/payload.mjs';

const root = resolve(import.meta.dirname, '..');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid package version');
const filename = `AGY-Local-${version}.zip`;
const required = [
    ...payload, '一键安装.cmd',
    ...['setup', 'config', 'files', 'payload', 'cli', 'runtime', 'update'].map(name => `installer/${name}.mjs`),
];
const documents = ['README.md', 'NOTICE', 'LICENSE'];
// Preserve the guide's relative links in the ZIP. These files stay out of the host install.
const guide = [
    'docs/quickstart.md', 'docs/quickstart/folders.svg',
    ...['extensions', 'bind', 'connected', 'send', 'reply', 'usage', 'aux-start', 'aux-ready']
        .map(name => `docs/quickstart/${name}.png`),
];

// Node 22.0 and 22.1 predate the built-in CRC-32 helper.
function checksum(bytes) {
    if (zlib.crc32) return zlib.crc32(bytes);
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return ~crc >>> 0;
}

// Use fixed DOS timestamps and forward slashes so local builds give identical
// archives regardless of checkout times and the host's path separator.
const entries = [];
const directory = [];
let offset = 0;
function addFile(source, document = false) {
    const path = join(root, source);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) throw new Error(`Missing or empty package file: ${source}`);
    const name = Buffer.from(document ? `AGY-Local-${source}` : source, 'utf8');
    const data = source.endsWith('.cmd')
        ? Buffer.from(readFileSync(path, 'utf8').replace(/\r?\n/g, '\r\n'))
        : readFileSync(path);
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // ZIP 2.0
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(8, 8); // DEFLATE
    local.writeUInt16LE(0x0021, 12); // 1980-01-01
    local.writeUInt32LE(checksum(data), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 30); // Shared header fields through extra field length
    central.writeUInt32LE(offset, 42);
    directory.push(Buffer.concat([central, name]));
    entries.push(local, name, compressed);
    offset += local.length + name.length + compressed.length;
}

for (const file of required) addFile(file);
for (const file of documents) addFile(file, true);
for (const file of guide) addFile(file);

const index = Buffer.concat(directory);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(directory.length, 8);
end.writeUInt16LE(directory.length, 10);
end.writeUInt32LE(index.length, 12);
end.writeUInt32LE(offset, 16);
const archive = Buffer.concat([...entries, index, end]);
const digest = createHash('sha256').update(archive).digest('hex');
const dist = join(root, 'dist');
mkdirSync(dist, { recursive: true });
writeFileSync(join(dist, filename), archive);
writeFileSync(join(dist, filename + '.sha256'), `${digest}  ${filename}\n`);
console.log(`dist/${filename} (${directory.length} files)\nSHA256 ${digest}`);
