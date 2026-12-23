// AGY launches this minimal stdio transport. It has no tool implementations,
// prompts, file operations, or network listener. The session owns the pipe.
import { createConnection } from 'node:net';

const { KOK_PIPE: pipe, KOK_NONCE: nonce } = process.env;
if (!pipe || !/^[a-f0-9]{64}$/.test(nonce ?? '')) process.exit(1);
const socket = createConnection({ path: pipe });
socket.on('error', () => process.exit(1));
socket.on('close', () => process.exit(0));
process.stdout.on('error', () => process.exit(1));
process.stdin.on('error', () => process.exit(1));
socket.on('connect', () => {
    socket.write(nonce + '\n');
    socket.pipe(process.stdout);
    process.stdin.pipe(socket);
});
