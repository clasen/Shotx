import { appendFile, mkdir, open, readFile, rename, rm, stat, truncate } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { v7 as uuidv7 } from 'uuid';

const logVersion = 1;
const defaultCompactBytes = 1024 * 1024;
const rewriteChunkLength = 256 * 1024;

function createHistories() {
    return { rooms: new Map(), clients: new Map() };
}

function appendToHistory(histories, { kind, key, entries }, prune) {
    const history = histories[kind].get(key) ?? { nextSeq: 1, entries: [] };
    for (const entry of entries) {
        if (entry.seq !== history.nextSeq) {
            throw new Error(`Unexpected sequence ${entry.seq} in ${kind}, expected ${history.nextSeq}`);
        }
        history.entries.push(entry);
        history.nextSeq += 1;
    }
    prune(history.entries);
    histories[kind].set(key, history);
}

/** Sequenced histories that live as long as the server instance. */
export class MemoryStore {
    constructor({ prune }) {
        this.prune = prune;
        this.epoch = uuidv7();
        this.histories = createHistories();
    }

    async load() {}

    async read(kind, key) {
        return this.histories[kind].get(key) ?? { nextSeq: 1, entries: [] };
    }

    async append(kind, key, entries) {
        appendToHistory(this.histories, { kind, key, entries }, this.prune);
    }
}

/**
 * Sequenced histories and offline messages in an append-only JSON Lines file.
 *
 * All state is held in memory and changes only after its line is written. The file is rewritten
 * without discarded entries once it doubles its last compacted size. It must have a single writer.
 */
export class LogStore {
    constructor(file, { prune, log, compactBytes = defaultCompactBytes }) {
        this.file = file;
        this.prune = prune;
        this.log = log;
        this.compactBytes = compactBytes;
        this.compactAt = compactBytes;
        this.epoch = null;
        this.histories = createHistories();
        this.offline = new Map();
        this.size = 0;
        // Bytes after `size` belong to a write that did not complete.
        this.torn = false;
        this.pending = [];
        this.loading = null;
        this.writing = null;
    }

    load() {
        this.loading ??= this._load().catch((error) => {
            this.loading = null;
            throw error;
        });
        return this.loading;
    }

    async read(kind, key) {
        await this.load();
        return this.histories[kind].get(key) ?? { nextSeq: 1, entries: [] };
    }

    append(kind, key, entries) {
        return this._commit({ kind, key, entries });
    }

    async readOffline(room) {
        await this.load();
        return this.offline.get(room) ?? [];
    }

    appendOffline(room, message) {
        return this._commit({ kind: 'offline', key: room, message });
    }

    clearOffline(room) {
        return this._commit({ kind: 'offline', key: room, cleared: true });
    }

    /** Resolves when no write is in progress. */
    async flush() {
        await this.writing;
    }

    async _load() {
        this.histories = createHistories();
        this.offline = new Map();
        this.epoch = null;

        let content;
        try {
            content = await readFile(this.file);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            this.epoch = uuidv7();
            await this._rewrite();
            return;
        }

        let start = 0;
        for (let end = content.indexOf('\n'); end !== -1; end = content.indexOf('\n', start)) {
            try {
                const record = JSON.parse(content.toString('utf8', start, end));
                if (start === 0) this._applyHeader(record);
                else this._apply(record);
            } catch (error) {
                throw new Error(`Corrupt persistence log: ${this.file} at byte ${start}`, { cause: error });
            }
            start = end + 1;
        }
        if (this.epoch === null) throw new Error(`Corrupt persistence log: ${this.file} has no header`);
        this.size = start;
        this.torn = start < content.length;
    }

    _applyHeader({ version, epoch }) {
        if (version !== logVersion) throw new Error(`Unsupported log version: ${version}`);
        if (typeof epoch !== 'string' || epoch.length === 0) throw new Error('Invalid log epoch');
        this.epoch = epoch;
    }

    _apply(record) {
        const { kind, key } = record;
        if (kind === 'offline') {
            if (record.cleared) this.offline.delete(key);
            else if (this.offline.has(key)) this.offline.get(key).push(record.message);
            else this.offline.set(key, [record.message]);
        } else if (record.nextSeq !== undefined) {
            this.histories[kind].set(key, { nextSeq: record.nextSeq, entries: [] });
        } else {
            appendToHistory(this.histories, record, this.prune);
        }
    }

    _commit(record) {
        return new Promise((resolve, reject) => {
            const line = `${JSON.stringify(record)}\n`;
            this.pending.push({ record, line, resolve, reject });
            this.writing ??= this._drain();
        });
    }

    async _drain() {
        while (this.pending.length > 0) {
            // Group the commits made in the same turn into one write.
            await nextTurn();
            const batch = this.pending;
            this.pending = [];
            try {
                await this.load();
                await this._write(batch.map(({ line }) => line).join(''));
                for (const { record } of batch) this._apply(record);
            } catch (error) {
                for (const { reject } of batch) reject(error);
                continue;
            }
            for (const { resolve } of batch) resolve();
            if (this.size >= this.compactAt) await this._compact();
        }
        this.writing = null;
    }

    async _write(data) {
        let actual;
        try {
            actual = (await stat(this.file)).size;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            await this._rewrite();
            actual = this.size;
        }
        if (actual !== this.size) {
            if (!this.torn || actual < this.size) {
                throw new Error(`Persistence log was changed by another writer: ${this.file}`);
            }
            await truncate(this.file, this.size);
        }
        this.torn = true;
        await appendFile(this.file, data);
        this.torn = false;
        this.size += Buffer.byteLength(data);
    }

    async _compact() {
        try {
            await this._rewrite();
            this.compactAt = Math.max(this.compactBytes, this.size * 2);
        } catch (error) {
            this.log.error(`Failed to compact the persistence log: ${this.file}`, error);
            this.compactAt = this.size + this.compactBytes;
        }
    }

    async _rewrite() {
        const temporary = `${this.file}.tmp`;
        let size = 0;
        await mkdir(dirname(this.file), { recursive: true });
        try {
            const handle = await open(temporary, 'w');
            try {
                let chunk = '';
                const writeChunk = async () => {
                    await handle.appendFile(chunk);
                    size += Buffer.byteLength(chunk);
                    chunk = '';
                };
                for (const record of this._snapshot()) {
                    chunk += `${JSON.stringify(record)}\n`;
                    if (chunk.length >= rewriteChunkLength) await writeChunk();
                }
                await writeChunk();
                // The rename replaces every stored message, so the new file must be on disk first.
                await handle.sync();
            } finally {
                await handle.close();
            }
            await rename(temporary, this.file);
        } catch (error) {
            await rm(temporary, { force: true });
            throw error;
        }
        this.size = size;
        this.torn = false;
    }

    * _snapshot() {
        yield { version: logVersion, epoch: this.epoch };
        for (const [kind, histories] of Object.entries(this.histories)) {
            for (const [key, { nextSeq, entries }] of histories) {
                // Readers may prune the live array while the file is being written.
                const retained = [...entries];
                yield { kind, key, nextSeq: nextSeq - retained.length };
                for (const entry of retained) yield { kind, key, entries: [entry] };
            }
        }
        for (const [key, messages] of this.offline) {
            for (const message of messages) yield { kind: 'offline', key, message };
        }
    }
}
