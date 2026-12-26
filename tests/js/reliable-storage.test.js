import { createServer } from 'http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'assert';
import { SxServer } from 'shotx';


function clientKey(clientId) {
    return JSON.stringify([null, clientId]);
}

async function createTempDir() {
    return mkdtemp(join(tmpdir(), 'shotx-storage-'));
}

function createSxServer(dir, reliable) {
    return new SxServer(createServer(), {}, { debug: 'none', path: dir, reliable });
}

async function disposeServer(sxServer) {
    try {
        sxServer.io.close();
    } catch {}
    await sxServer.store.flush();
}

describe('SxServer reliable storage', function () {

    it('serves reliable room and client state from memory without touching the disk', async function () {
        const dir = await createTempDir();
        const sxServer = createSxServer(dir, { enabled: true, storage: 'memory' });
        try {
            const published = await sxServer._sendReliableRoomMessage('memory-room', 'alpha', { n: 1 });
            assert.strictEqual(published.seq, 1);
            assert.strictEqual(typeof published.id, 'string');

            sxServer.onMessage('echo', async (data) => ({ echoed: data }));
            const response = await sxServer.handleReliableClientMessage(
                {
                    id: 'socket-1',
                    reliableClientEnabled: true,
                    reliableClientId: 'memory-client',
                    reliableClientKey: clientKey('memory-client')
                },
                { meta: { type: 'echo', id: 'message-1', stream: 'memory-client', seq: 1 }, data: { n: 1 } }
            );

            assert.deepStrictEqual(response, {
                meta: { success: true, reliable: true, seq: 1, id: 'message-1' },
                data: { echoed: { n: 1 } }
            });
            await sxServer.store.flush();
            assert.deepStrictEqual(await readdir(dir), []);
        } finally {
            await disposeServer(sxServer);
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('starts a fresh memory session on the same path when the server is recreated', async function () {
        const dir = await createTempDir();
        const servers = [];
        try {
            const first = createSxServer(dir, { enabled: true, storage: 'memory' });
            servers.push(first);
            assert.strictEqual((await first._sendReliableRoomMessage('session-room', 'alpha', { n: 1 })).seq, 1);
            await disposeServer(first);

            const second = createSxServer(dir, { enabled: true, storage: 'memory' });
            servers.push(second);
            assert.strictEqual((await second._sendReliableRoomMessage('session-room', 'beta', { n: 2 })).seq, 1);
        } finally {
            for (const sxServer of servers) await disposeServer(sxServer);
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('persists disk storage in a real file and continues the sequence across instances', async function () {
        const dir = await createTempDir();
        const servers = [];
        try {
            const first = createSxServer(dir, { enabled: true, storage: 'disk' });
            servers.push(first);
            assert.strictEqual((await first._sendReliableRoomMessage('disk-room', 'alpha', { n: 1 })).seq, 1);
            assert.strictEqual((await first._sendReliableRoomMessage('disk-room', 'beta', { n: 2 })).seq, 2);
            await disposeServer(first);

            const second = createSxServer(dir, { enabled: true, storage: 'disk' });
            servers.push(second);
            assert.strictEqual((await second._sendReliableRoomMessage('disk-room', 'gamma', { n: 3 })).seq, 3);
            const { nextSeq, entries } = await second.reliableStore.read('rooms', 'disk-room');
            assert.strictEqual(nextSeq, 4);
            assert.deepStrictEqual(entries.map(({ data }) => data), [{ n: 1 }, { n: 2 }, { n: 3 }]);
            assert.strictEqual(second.reliableStore.epoch, first.reliableStore.epoch);
        } finally {
            for (const sxServer of servers) await disposeServer(sxServer);
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('keeps in-memory room and client history independent from the objects it returns', async function () {
        const dir = await createTempDir();
        const sxServer = createSxServer(dir, { enabled: true, storage: 'memory' });
        try {
            sxServer.onMessage('echo', async (data) => ({ echoed: data }));

            const published = { n: 1, nested: { value: 'original' } };
            await sxServer._sendReliableRoomMessage('alias-room', 'alpha', published);
            published.n = 999;
            published.nested.value = 'mutated';

            const replayed = [];
            await sxServer.replayReliableMessages(
                'alias-room',
                { emit: (event, envelope) => replayed.push(envelope) },
                { startSeq: 1, hasCursor: false }
            );
            assert.deepStrictEqual(
                replayed.map((envelope) => envelope.data),
                [{ n: 1, nested: { value: 'original' } }]
            );

            const socket = {
                id: 'socket-1',
                reliableClientEnabled: true,
                reliableClientId: 'alias-client',
                reliableClientKey: clientKey('alias-client')
            };
            const request = {
                meta: { type: 'echo', id: 'message-1', stream: 'alias-client', seq: 1 },
                data: { n: 5 }
            };

            const response = await sxServer.handleReliableClientMessage(socket, request);
            response.data.echoed.n = 999;
            response.meta.seq = 99;

            const duplicate = await sxServer.handleReliableClientMessage(socket, request);
            assert.deepStrictEqual(duplicate, {
                meta: { success: true, reliable: true, seq: 1, id: 'message-1' },
                data: { echoed: { n: 5 } }
            });
        } finally {
            await disposeServer(sxServer);
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('ignores and preserves persisted reliable logs when storage is memory', async function () {
        const dir = await createTempDir();
        const disk = createSxServer(dir, { enabled: true, storage: 'disk' });
        await disk._sendReliableRoomMessage('disk-room', 'alpha', { n: 1 });
        await disposeServer(disk);
        const existing = await readFile(join(dir, 'shotx.jsonl'), 'utf8');
        const sxServer = createSxServer(dir, { enabled: true, storage: 'memory' });
        try {
            assert.strictEqual((await sxServer._sendReliableRoomMessage('disk-room', 'alpha', { n: 1 })).seq, 1);
            assert.strictEqual(await readFile(join(dir, 'shotx.jsonl'), 'utf8'), existing);
        } finally {
            await disposeServer(sxServer);
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('leaves no sequence gap when a memory payload cannot be snapshotted', async function () {
        const dir = await createTempDir();
        const sxServer = createSxServer(dir, { enabled: true, storage: 'memory' });
        try {
            sxServer.onMessage('echo', async (data) => ({ echoed: data }));

            const circular = {};
            circular.self = circular;

            await assert.rejects(
                () => sxServer._sendReliableRoomMessage('gap-room', 'alpha', circular),
                /circular/i
            );
            assert.deepStrictEqual(await sxServer.reliableStore.read('rooms', 'gap-room'), { nextSeq: 1, entries: [] });
            assert.strictEqual((await sxServer._sendReliableRoomMessage('gap-room', 'alpha', { n: 1 })).seq, 1);

            const socket = {
                id: 'socket-1',
                reliableClientEnabled: true,
                reliableClientId: 'gap-client',
                reliableClientKey: clientKey('gap-client')
            };
            // The handler already ran, so its sequence is acknowledged with an error.
            const failed = await sxServer.handleReliableClientMessage(socket, {
                meta: { type: 'echo', id: 'gap-message', stream: 'gap-client', seq: 1 },
                data: circular
            });
            assert.match(failed.meta.error, /circular/i);
            assert.deepStrictEqual(
                { ...failed.meta, error: null },
                { success: false, code: 2004, error: null, reliable: true, seq: 1, id: 'gap-message' }
            );
            assert.strictEqual((await sxServer.reliableStore.read('clients', clientKey('gap-client'))).nextSeq, 2);
            assert.deepStrictEqual(
                await sxServer.handleReliableClientMessage(socket, {
                    meta: { type: 'echo', id: 'next-message', stream: 'gap-client', seq: 2 },
                    data: { n: 1 }
                }),
                { meta: { success: true, reliable: true, seq: 2, id: 'next-message' }, data: { echoed: { n: 1 } } }
            );
        } finally {
            await disposeServer(sxServer);
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('deduplicates retained ACKs after pruning by count and age', async function (t) {
        const dir = await createTempDir();
        const server = createSxServer(dir, { maxMessagesPerRoom: 2, storage: 'memory' });
        t.after(async () => {
            await disposeServer(server);
            await rm(dir, { recursive: true, force: true });
        });
        let calls = 0;
        server.onMessage('count', () => ++calls);
        const socket = { reliableClientId: 'device', reliableClientKey: clientKey('device') };
        const send = (seq) => server.handleReliableClientMessage(socket, {
            meta: { type: 'count', id: String(seq), stream: 'device', seq }
        });
        for (const seq of [1, 2, 3]) await send(seq);
        assert.strictEqual((await send(1)).meta.code, 'RELIABLE_RESYNC_REQUIRED');
        assert.strictEqual((await send(2)).data, 2);
        const { entries } = await server.reliableStore.read('clients', socket.reliableClientKey);
        entries[0].storedAt = 0;
        assert.strictEqual((await send(2)).meta.code, 'RELIABLE_RESYNC_REQUIRED');
        assert.strictEqual((await send(3)).data, 3);
        assert.strictEqual(calls, 3);
    });

    it('defaults to disk storage and rejects an unknown storage mode', function () {
        const defaultServer = createSxServer('/tmp', undefined);
        assert.strictEqual(defaultServer.reliable.storage, 'disk');
        defaultServer.io.close();

        const partialServer = createSxServer('/tmp', { enabled: true });
        assert.strictEqual(partialServer.reliable.storage, 'disk');
        partialServer.io.close();

        assert.throws(
            () => createSxServer('/tmp', { enabled: true, storage: 'tape' }),
            /reliable\.storage must be one of: memory, disk/
        );
    });
});
