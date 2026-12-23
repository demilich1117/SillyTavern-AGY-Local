import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Only the observations used by fixedSections survive a server restart.
// Map insertion order is the least-recently-used order, not a sort by ID.
const maxBytes=128*1024;
const fingerprint=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
function check(valid) {
    if (!valid) throw new Error('学习记录不可用');
}

function decode(data) {
    check(data?.version===1 && Array.isArray(data.profiles) && data.profiles.length<=16);
    const profiles=new Map();
    for (const entry of data.profiles) {
        check(Array.isArray(entry) && entry.length===2);
        const [id,rows]=entry;
        check(fingerprint(id) && !profiles.has(id) && Array.isArray(rows) && rows.length>0 && rows.length<=48);
        const slots=new Map();
        for (const row of rows) {
            check(Array.isArray(row) && row.length===4);
            const [slot,key,run,unstable]=row;
            check(Number.isInteger(slot) && slot>=0 && slot<=10000 && !slots.has(slot) && fingerprint(key));
            check(Number.isInteger(run) && run>=0 && run<=3 && typeof unstable==='boolean');
            slots.set(slot,{key,run,unstable});
        }
        profiles.set(id,slots);
    }
    return profiles;
}

function encode(profiles) {
    const data={version:1,profiles:[]};
    for (const [id,slots] of profiles) {
        if (slots.size) data.profiles.push([id,Array.from(slots,([slot,{key,run,unstable}])=>[slot,key,run,unstable])]);
    }
    decode(data); // Validate the allowlisted values on the write path as well.
    return JSON.stringify(data)+'\n';
}

async function stat(path) {
    try { return await lstat(path); }
    catch (err) { if (err.code!=='ENOENT') throw err; }
}

class LearningStore {
    profiles=new Map();
    available=false;
    loaded=false;

    constructor(root) {
        if (root) {
            this.root=resolve(root);
            this.directory=join(this.root,'agy-local');
            this.file=join(this.directory,'learning.json');
        }
    }

    // No paths come from browser requests. Refuse symlinks and hard links
    // rather than reading or replacing files outside this account.
    async inspect() {
        check(this.root && (await lstat(this.root)).isDirectory());
        if (!await stat(this.directory)) await mkdir(this.directory,{mode:0o700});
        check((await lstat(this.directory)).isDirectory());
        const file=await stat(this.file);
        check(!file || (file.isFile() && file.nlink===1));
        return file;
    }

    async load() {
        try {
            const file=await this.inspect();
            if (file) {
                check(file.size<=maxBytes);
                const text=await readFile(this.file,'utf8');
                this.profiles=decode(JSON.parse(text));
                this.saved=text;
            } else {
                await this.replace(encode(this.profiles));
            }
            this.loaded=this.available=true;
        } catch {
            // Preserve an unreadable or newer file until the user explicitly
            // clears it. Normal conversation can still learn in memory.
            this.loaded=this.available=false;
        }
    }

    async replace(text) {
        const tmp=join(this.directory,'.learning-'+randomUUID()+'.tmp');
        const handle=await open(tmp,'wx',0o600);
        try {
            try {
                await handle.writeFile(text);
                await handle.sync();
            } finally { await handle.close(); }
            await rename(tmp,this.file);
            this.saved=text;
        } catch (err) {
            await unlink(tmp).catch(()=>{});
            throw err;
        }
    }

    // The conversation serializes updates and explicit clears. Finish the
    // write before acknowledging a successful turn, even during shutdown.
    save() {
        return this.pending=this.persist();
    }

    async persist() {
        if (!this.loaded) return;
        try {
            const text=encode(this.profiles);
            const file=await this.inspect();
            if (file) {
                // Do not overwrite a concurrent edit or another server's data.
                check(file.size<=maxBytes && await readFile(this.file,'utf8')===this.saved);
                if (text===this.saved) {
                    this.available=true;
                    return;
                }
            }
            await this.replace(text);
            this.available=true;
        } catch { this.available=false; }
    }

    clear() {
        return this.pending=this.empty();
    }

    async empty() {
        try {
            await this.inspect();
            await this.replace(encode(new Map()));
            this.profiles.clear();
            this.loaded=this.available=true;
        } catch (err) {
            this.available=false;
            throw err;
        }
    }
}

export async function openLearning(root) {
    const store=new LearningStore(root);
    await store.load();
    return store;
}
