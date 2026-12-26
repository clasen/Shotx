import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import SxServer from 'shotx/server';
import SxClient from 'shotx/client';
import { LogStore } from '../../packages/shotx/store.js';

const testTimeout = { timeout: 10_000 };
const clientKey = JSON.stringify([null, 'client']);

function defer() {
    let resolve;
    const promise = new Promise((resolvePromise) => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}

async function createDirectory(t) {
    const directory = await mkdtemp(join(tmpdir(), 'shotx-persistence-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

async function createLog(t) {
    const file = join(await createDirectory(t), 'shotx.jsonl');
    const errors = [];
    return {
        file,
        errors,
        open: ({ prune = () => {}, compactBytes } = {}) => new LogStore(file, {
            prune,
            compactBytes,
            log: { error: (...args) => errors.push(args) }
        })
    };
}

const entry = (seq, data = seq) => ({ seq, id: `id-${seq}`, data, storedAt: 1 });
const keep = (count) => (entries) => entries.splice(0, Math.max(0, entries.length - count));

function createSxServer(path, reliable = { enabled: true, storage: 'disk' }) {
    return new SxServer(createServer(), {}, { path, reliable });
}

function trackWrites(store) {
    const writes = [];
    const write = store._write;
    store._write = function (data) {
        writes.push(data);
        return write.call(this, data);
    };
    return writes;
}

/** Holds every write until released and reports when the first one starts. */
function holdWrites(store) {
    const started = defer();
    const gate = defer();
    const write = store._write;
    store._write = async function (data) {
        started.resolve();
        await gate.promise;
        return write.call(this, data);
    };
    return { started: started.promise, release: gate.resolve };
}

function trackEmissions(sxServer) {
    const emitted = [];
    sxServer.io.to = (room) => ({ emit: (event, { meta, data }) => emitted.push([room, meta.seq, data]) });
    return emitted;
}

describe('LogStore', function () {
    it('restores histories, offline messages and the epoch from disk', async (t) => {
        const log = await createLog(t);
        const first = log.open();
        await first.append('rooms', '__proto__', [entry(1), entry(2)]);
        await first.append('rooms', 'line\nbreak', [entry(1, 'ñ\n')]);
        await first.append('clients', clientKey, [entry(1)]);
        await first.appendOffline('kept', { type: 'notice', data: 1 });
        await first.appendOffline('sent', { type: 'notice', data: 2 });
        await first.clearOffline('sent');

        const second = log.open();
        await second.load();
        assert.equal(second.epoch, first.epoch);
        assert.deepEqual(second.histories, first.histories);
        assert.deepEqual(second.offline, new Map([['kept', [{ type: 'notice', data: 1 }]]]));
        await second.append('rooms', '__proto__', [entry(3)]);
        assert.deepEqual(await second.read('rooms', '__proto__'), { nextSeq: 4, entries: [entry(1), entry(2), entry(3)] });
    });

    it('appends without rewriting the messages already stored', async (t) => {
        const log = await createLog(t);
        const store = log.open();
        await store.append('rooms', 'room', [entry(1, 'x'.repeat(10_000))]);
        const before = await readFile(log.file, 'utf8');
        await store.append('rooms', 'room', [entry(2)]);
        const after = await readFile(log.file, 'utf8');
        assert.ok(after.startsWith(before));
        assert.ok(after.length - before.length < 200);
    });

    it('groups concurrent commits into one write', async (t) => {
        const store = (await createLog(t)).open();
        const writes = trackWrites(store);
        await Promise.all([
            store.append('rooms', 'a', [entry(1)]),
            store.append('rooms', 'b', [entry(1)]),
            store.append('clients', clientKey, [entry(1)])
        ]);
        assert.equal(writes.length, 1);
        assert.equal(store.histories.rooms.size, 2);
        assert.equal(store.histories.clients.size, 1);
    });

    it('rejects only the commit that cannot be serialized', async (t) => {
        const store = (await createLog(t)).open();
        const results = await Promise.allSettled([
            store.append('rooms', 'a', [entry(1, 1n)]),
            store.append('rooms', 'b', [entry(1)])
        ]);
        assert.deepEqual(results.map(({ status }) => status), ['rejected', 'fulfilled']);
        assert.equal((await store.read('rooms', 'a')).nextSeq, 1);
    });

    it('discards the unfinished line left by a crash', async (t) => {
        const log = await createLog(t);
        await log.open().append('rooms', 'room', [entry(1)]);
        await appendFile(log.file, '{"kind":"rooms","key":"room","entries":[{"seq":2,"da');

        const recovered = log.open();
        assert.equal((await recovered.read('rooms', 'room')).nextSeq, 2);
        await recovered.append('rooms', 'room', [entry(2, 'again')]);
        assert.deepEqual((await log.open().read('rooms', 'room')).entries, [entry(1), entry(2, 'again')]);
    });

    it('recovers from a partial write without keeping any of it', async (t) => {
        const log = await createLog(t);
        const store = log.open();
        await store.append('rooms', 'room', [entry(1)]);
        const write = store._write;
        store._write = async function (data) {
            store._write = write;
            this.torn = true;
            await appendFile(this.file, data.slice(0, -5));
            throw new Error('disk full');
        };
        const failed = await Promise.allSettled([
            store.append('rooms', 'room', [entry(2, 'lost')]),
            store.append('rooms', 'other', [entry(1, 'lost')])
        ]);
        assert.deepEqual(failed.map(({ reason }) => reason?.message), ['disk full', 'disk full']);
        assert.equal((await store.read('rooms', 'room')).nextSeq, 2);

        await store.append('rooms', 'room', [entry(2, 'saved')]);
        const reloaded = log.open();
        assert.deepEqual((await reloaded.read('rooms', 'room')).entries, [entry(1), entry(2, 'saved')]);
        assert.equal((await reloaded.read('rooms', 'other')).nextSeq, 1);
    });

    it('refuses a corrupt log without changing it and loads once it is repaired', async (t) => {
        const log = await createLog(t);
        await log.open().append('rooms', 'room', [entry(1)]);
        const valid = await readFile(log.file, 'utf8');
        const store = log.open();
        for (const corrupt of ['', '5\n', '{"version":2,"epoch":"x"}\n', `${valid}not json\n`, `${valid}${valid.split('\n')[1]}\n`]) {
            await writeFile(log.file, corrupt);
            await assert.rejects(store.append('rooms', 'room', [entry(2)]), /Corrupt persistence log/);
            assert.equal(await readFile(log.file, 'utf8'), corrupt);
        }
        await writeFile(log.file, valid);
        await store.append('rooms', 'room', [entry(2)]);
        assert.equal((await log.open().read('rooms', 'room')).nextSeq, 3);
    });

    it('compacts discarded entries and keeps the state and sequences', async (t) => {
        const log = await createLog(t);
        const options = { prune: keep(3), compactBytes: 2000 };
        const store = log.open(options);
        await store.append('clients', clientKey, [entry(1)]);
        await store.appendOffline('kept', { type: 'notice', data: 1 });
        let largest = 0;
        for (let seq = 1; seq <= 300; seq += 1) {
            await store.append('rooms', 'room', [entry(seq)]);
            await store.flush();
            largest = Math.max(largest, (await stat(log.file)).size);
        }
        assert.ok(largest < 2200, `the log grew to ${largest} bytes`);
        assert.equal((await stat(log.file)).size, store.size);

        const reloaded = log.open(options);
        assert.deepEqual(await reloaded.read('rooms', 'room'), { nextSeq: 301, entries: [entry(298), entry(299), entry(300)] });
        assert.deepEqual(reloaded.histories, store.histories);
        assert.deepEqual(reloaded.offline, store.offline);
        assert.equal(reloaded.epoch, store.epoch);
        assert.deepEqual(await readdir(join(log.file, '..')), ['shotx.jsonl']);
    });

    it('keeps the sequence of a compacted history with no entries left', async (t) => {
        const log = await createLog(t);
        const options = { prune: keep(0), compactBytes: 1 };
        const store = log.open(options);
        await store.append('rooms', 'room', [entry(1), entry(2)]);
        await store.flush();
        assert.deepEqual(await log.open(options).read('rooms', 'room'), { nextSeq: 3, entries: [] });
    });

    it('writes a consistent log when a reader prunes during compaction', async (t) => {
        const log = await createLog(t);
        const store = log.open({ compactBytes: 1 });
        const entries = Array.from({ length: 40 }, (_, index) => entry(index + 1, 'x'.repeat(50_000)));
        const compact = store._compact;
        let pruning;
        store._compact = function () {
            pruning = setInterval(() => this.histories.rooms.get('room').entries.splice(0, 1));
            return compact.call(this).finally(() => clearInterval(pruning));
        };
        await store.append('rooms', 'room', entries);
        await store.flush();
        assert.deepEqual(await log.open().read('rooms', 'room'), { nextSeq: 41, entries });
    });

    it('keeps saving when compaction fails', async (t) => {
        const log = await createLog(t);
        const store = log.open({ compactBytes: 100 });
        await store.load();
        await mkdir(`${log.file}.tmp`);
        for (let seq = 1; seq <= 5; seq += 1) await store.append('rooms', 'room', [entry(seq)]);
        await store.flush();
        assert.ok(log.errors.length > 0);
        assert.equal((await log.open().read('rooms', 'room')).nextSeq, 6);
    });

    it('restores the whole log when the file is deleted while running', async (t) => {
        const log = await createLog(t);
        const store = log.open();
        await store.append('rooms', 'room', [entry(1)]);
        await rm(join(log.file, '..'), { recursive: true });
        await store.append('rooms', 'room', [entry(2)]);
        assert.deepEqual((await log.open().read('rooms', 'room')).entries, [entry(1), entry(2)]);
    });

    it('rejects writes after another writer changed the log', async (t) => {
        const log = await createLog(t);
        const first = log.open();
        const second = log.open();
        await first.append('rooms', 'room', [entry(1)]);
        await second.append('rooms', 'room', [entry(2)]);
        await assert.rejects(first.append('rooms', 'room', [entry(2)]), /another writer/);
        assert.equal((await log.open().read('rooms', 'room')).nextSeq, 3);
    });
});

describe('SxServer disk delivery', function () {
    it('emits and resolves room messages only after they are saved', testTimeout, async (t) => {
        const sxServer = createSxServer(await createDirectory(t));
        const emitted = trackEmissions(sxServer);
        const writes = holdWrites(sxServer.store);
        const resolved = [];
        const sending = ['a', 'b'].map((room) => sxServer.to(room).send('evt', room).then(({ seq }) => resolved.push([room, seq])));
        await writes.started;
        assert.deepEqual([emitted, resolved], [[], []]);
        assert.equal((await sxServer.store.read('rooms', 'a')).nextSeq, 1);
        writes.release();
        await Promise.all(sending);
        assert.deepEqual(emitted, [['a', 1, 'a'], ['b', 1, 'b']]);
        assert.deepEqual(resolved, [['a', 1], ['b', 1]]);
    });

    it('acknowledges a reliable client message only after its response is saved', testTimeout, async (t) => {
        const sxServer = createSxServer(await createDirectory(t));
        sxServer.onMessage('echo', (data) => ({ echoed: data }));
        const writes = holdWrites(sxServer.store);
        let acknowledged = false;
        const response = sxServer.handleReliableClientMessage(
            { id: 'socket', reliableClientId: 'client', reliableClientKey: clientKey },
            { meta: { type: 'echo', id: 'message-1', stream: 'client', seq: 1 }, data: 1 }
        ).finally(() => { acknowledged = true; });
        await writes.started;
        assert.equal(acknowledged, false);
        writes.release();
        assert.deepEqual(await response, {
            meta: { success: true, reliable: true, seq: 1, id: 'message-1' },
            data: { echoed: 1 }
        });
        const { nextSeq, entries } = await sxServer.store.read('clients', clientKey);
        assert.deepEqual([nextSeq, entries.length], [2, 1]);
    });

    it('commits a same-room burst together and keeps replay between bursts', async (t) => {
        const sxServer = createSxServer(await createDirectory(t));
        const writes = trackWrites(sxServer.store);
        const room = sxServer.to('burst');
        const replayed = [];
        const first = [room.send('evt', 1), room.send('evt', 2)];
        const replay = sxServer.replayReliableMessages('burst', {
            emit: (event, message) => replayed.push(message)
        }, { hasCursor: false });
        const second = [room.send('evt', 3), room.send('evt', 4)];
        await replay;
        const results = await Promise.all([...first, ...second]);
        assert.deepEqual(replayed, [1, 2].map((seq) => ({
            meta: { type: 'evt', id: results[seq - 1].id, stream: 'burst', seq },
            data: seq
        })));
        assert.deepEqual(results.map(({ seq }) => seq), [1, 2, 3, 4]);
        assert.equal(writes.length, 2);
        assert.deepEqual((await sxServer.store.read('rooms', 'burst')).entries.map(({ data }) => data), [1, 2, 3, 4]);
    });

    it('rejects every publish in a failed write without emitting or consuming sequences', async (t) => {
        const sxServer = createSxServer(await createDirectory(t));
        const emitted = trackEmissions(sxServer);
        const failure = new Error('write failed');
        const write = sxServer.store._write;
        sxServer.store._write = async () => { throw failure; };
        const room = sxServer.to('failed');
        const results = await Promise.allSettled([room.send('evt', 1), room.send('evt', 2), sxServer.to('other').send('evt', 1)]);
        assert.deepEqual(results.map(({ reason }) => reason), [failure, failure, failure]);
        assert.deepEqual(emitted, []);
        sxServer.store._write = write;
        assert.equal((await room.send('evt', 3)).seq, 1);
    });

    it('delivers bursts larger than retention and keeps the newest messages', async (t) => {
        const sxServer = createSxServer(await createDirectory(t), { enabled: true, storage: 'disk', maxMessagesPerRoom: 2 });
        const emitted = trackEmissions(sxServer);
        await Promise.all([1, 2, 3, 4, 5].map((data) => sxServer.to('small').send('evt', data)));
        assert.deepEqual(emitted, [1, 2, 3, 4, 5].map((n) => ['small', n, n]));
        assert.deepEqual((await sxServer.store.read('rooms', 'small')).entries.map(({ data }) => data), [4, 5]);
    });

    it('expires stored messages by age after a restart', async (t) => {
        const directory = await createDirectory(t);
        const first = createSxServer(directory);
        await first.store.append('rooms', 'room', [entry(1), entry(2)]);
        assert.deepEqual(
            await createSxServer(directory).replayReliableMessages('room', {}, { startSeq: 1, hasCursor: true, epoch: first.store.epoch }),
            { status: 'resync_required', reason: 'cursor_expired', earliestSeq: 3, latestSeq: 2 }
        );
    });
});

describe('SxServer with real clients on disk', function () {
    async function start(t, path, { port = 0, reliable } = {}) {
        const httpServer = createServer();
        const sxServer = new SxServer(httpServer, {}, { path, reliable });
        await new Promise((resolve) => httpServer.listen(port, '127.0.0.1', resolve));
        const close = () => new Promise((resolve) => sxServer.io.close(resolve));
        t.after(close);
        return { sxServer, close, port: httpServer.address().port };
    }

    function createClient(t, port, reliable) {
        const client = new SxClient(`http://127.0.0.1:${port}`, { reconnection: false }, { reliable });
        t.after(() => client.disconnect());
        return client;
    }

    it('adapts clients that used an older store when the log starts empty', testTimeout, async (t) => {
        const directory = await createDirectory(t);
        const reliable = { enabled: true, storage: 'disk' };
        const first = await start(t, directory, { reliable });
        first.sxServer.onMessage('echo', (data) => data);
        const client = createClient(t, first.port, { enabled: true, id: 'client' });
        const received = [];
        const resyncs = [];
        const delivered = defer();
        await client.connect('token');
        client.onMessage('feed', (data) => {
            received.push(data);
            if (data === 'new') delivered.resolve();
        });
        client.onMessage('sx_resync_required', ({ reason }) => resyncs.push(reason));
        await client.join('room');
        await client.send('echo', 1);
        await first.sxServer.to('room').send('feed', 'old');
        await first.close();
        client.disconnect();
        await rm(join(directory, 'shotx.jsonl'));
        // Versions that stored history in shotx.json did not identify it.
        client.reliableOutboundEpoch = null;
        client.reliableRooms.get('room').epoch = null;

        const second = await start(t, directory, { port: first.port, reliable });
        second.sxServer.onMessage('echo', (data) => data);
        await second.sxServer.to('room').send('feed', 'new');
        await client.connect('token');
        assert.equal(await client.send('echo', 2), 2);
        await delivered.promise;
        assert.deepEqual(received, ['old', 'new']);
        assert.deepEqual(resyncs, ['server_restarted']);
    });

    it('delivers an offline message that is still being saved when a client joins', testTimeout, async (t) => {
        const directory = await createDirectory(t);
        const { sxServer, port } = await start(t, directory);
        const writes = holdWrites(sxServer.store);
        const saving = sxServer.to('room').send('notice', 'offline');
        await writes.started;
        const client = createClient(t, port);
        const received = defer();
        await client.connect('token');
        client.onMessage('notice', received.resolve);
        const joining = client.join('room');
        writes.release();
        await Promise.all([saving, joining]);
        assert.equal(await received.promise, 'offline');
        assert.deepEqual(await sxServer.store.readOffline('room'), []);
    });
});
