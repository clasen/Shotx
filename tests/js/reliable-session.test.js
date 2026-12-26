import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { it } from 'node:test';
import SxServer from 'shotx/server';
import SxClient from 'shotx/client';

const timeoutMs = 5000;

async function waitFor(check) {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
        assert.ok(Date.now() < deadline, 'delivery did not complete');
        await delay(5);
    }
}

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'shotx-session-'));
    const servers = [];
    const clients = [];
    t.after(async () => {
        for (const client of clients) client.disconnect();
        for (const server of servers) await server.close();
        await rm(directory, { recursive: true, force: true });
    });
    return {
        async start(port = 0) {
            const httpServer = createServer();
            const sx = new SxServer(httpServer, {}, { path: directory, reliable: { enabled: true, storage: 'memory' } });
            let closed = false;
            const server = {
                sx,
                async close() {
                    if (closed) return;
                    closed = true;
                    await new Promise((resolve) => sx.io.close(resolve));
                    while (sx.roomOperations.size || sx.clientOperations.size) {
                        await Promise.allSettled([...sx.roomOperations.values(), ...sx.clientOperations.values()]);
                    }
                    await sx.store.flush();
                }
            };
            servers.push(server);
            await new Promise((resolve, reject) => {
                httpServer.once('error', reject);
                httpServer.listen(port, '127.0.0.1', resolve);
            });
            server.port = httpServer.address().port;
            return server;
        },
        client(port, reliable = true) {
            const client = new SxClient(`http://127.0.0.1:${port}`, { reconnection: false }, {
                timeout: timeoutMs,
                reliable: { enabled: reliable, id: 'session-client' }
            });
            clients.push(client);
            return client;
        }
    };
}

it('resumes a room from the new history after a memory restart even when sequence numbers match', { timeout: 15000 }, async (t) => {
    const test = await fixture(t);
    const first = await test.start();
    const client = test.client(first.port, false);
    const received = [];
    const resyncs = [];
    await client.connect('token');
    client.onMessage('feed', (data) => received.push(data));
    client.onMessage('sx_resync_required', (data) => resyncs.push(data));
    await client.join('room');
    await first.sx.to('room').send('feed', 'before restart');
    await waitFor(() => received.length === 1);
    await first.close();
    await waitFor(() => !client.isConnected);

    const second = await test.start(first.port);
    await second.sx.to('room').send('feed', 'after restart');
    await client.connect('token');
    assert.equal(resyncs.length, 1);
    assert.equal(resyncs[0].reason, 'server_restarted');
    assert.equal(client.joinedRooms.has('room'), true);

    await waitFor(() => received.length === 2);
    await second.sx.to('room').send('feed', 'next message');
    await waitFor(() => received.length === 3);
    assert.deepEqual(received, ['before restart', 'after restart', 'next message']);
});

it('starts a new outbound sequence after a memory restart when every earlier command was acknowledged', { timeout: 15000 }, async (t) => {
    const test = await fixture(t);
    const first = await test.start();
    first.sx.onMessage('echo', (data, socket, meta) => meta.seq);
    const client = test.client(first.port);
    await client.connect('token');
    assert.equal(await client.send('echo', {}), 1);
    const oldEpoch = client.reliableOutboundEpoch;
    await first.close();
    await waitFor(() => !client.isConnected);

    const second = await test.start(first.port);
    second.sx.onMessage('echo', (data, socket, meta) => meta.seq);
    await client.connect('token');
    assert.notEqual(client.reliableOutboundEpoch, oldEpoch);
    assert.equal(await client.send('echo', {}), 1);
});

it('binds an empty room to the new history before receiving its first message', { timeout: 15000 }, async (t) => {
    const test = await fixture(t);
    const first = await test.start();
    const client = test.client(first.port, false);
    const received = [];
    const resyncs = [];
    await client.connect('token');
    client.onMessage('feed', (data) => received.push(data));
    client.onMessage('sx_resync_required', (data) => resyncs.push(data));
    await client.join('empty-room');
    await first.close();
    await waitFor(() => !client.isConnected);

    const second = await test.start(first.port);
    await client.connect('token');
    await second.sx.to('empty-room').send('feed', 'first');
    await waitFor(() => received.length === 1);
    client.disconnect();
    await second.sx.to('empty-room').send('feed', 'second');
    await client.connect('token');
    assert.deepEqual(resyncs, []);
    await waitFor(() => received.length === 2);
    assert.deepEqual(received, ['first', 'second']);
});

it('does not repeat an unacknowledged command against a new memory history', { timeout: 15000 }, async (t) => {
    const test = await fixture(t);
    const first = await test.start();
    const client = test.client(first.port);
    let executions = 0;
    first.sx.onMessage('commit', (data, socket) => {
        executions += 1;
        socket.conn.close();
        return 'committed';
    });
    await client.connect('token');
    const pending = client.send('commit', {});
    const rejected = assert.rejects(pending, { code: 'RELIABLE_RESYNC_REQUIRED' });
    await waitFor(() => executions === 1 && !client.isConnected);
    await first.close();

    const second = await test.start(first.port);
    second.sx.onMessage('commit', (data, socket, meta) => {
        executions += 1;
        return meta.seq;
    });
    await client.connect('token');
    await rejected;
    assert.equal(executions, 1);
    assert.equal(client.reliableOutbox.size, 0);
    assert.equal(await client.send('commit', {}), 1);
    assert.equal(executions, 2);
});

it('renumbers commands queued while offline onto a new memory history', { timeout: 15000 }, async (t) => {
    const test = await fixture(t);
    const first = await test.start();
    const client = test.client(first.port);
    first.sx.onMessage('echo', (data, socket, meta) => meta.seq);
    await client.connect('token');
    assert.equal(await client.send('echo', {}), 1);
    assert.equal(await client.send('echo', {}), 2);
    await first.close();
    await waitFor(() => !client.isConnected);

    const queued = [client.send('echo', 'a'), client.send('echo', 'b')];
    await waitFor(() => client.reliableOutbox.size === 2);
    const ids = [...client.reliableOutbox.values()].map((record) => record.meta.id);

    const second = await test.start(first.port);
    const received = [];
    second.sx.onMessage('echo', (data, socket, meta) => {
        received.push({ data, id: meta.id, seq: meta.seq });
        return meta.seq;
    });
    await client.connect('token');
    assert.deepEqual(await Promise.all(queued), [1, 2]);
    assert.deepEqual(received, [
        { data: 'a', id: ids[0], seq: 1 },
        { data: 'b', id: ids[1], seq: 2 }
    ]);
    assert.equal(await client.send('echo', 'c'), 3);
});

it('keeps the history identity with a persisted cursor and replaces its sequence after resynchronization', async () => {
    let stored;
    const request = (result, update) => {
        const value = { result };
        queueMicrotask(() => {
            if (update) update();
            value.onsuccess();
        });
        return value;
    };
    const store = {
        get: () => request(stored),
        put: (record) => request(undefined, () => { stored = record; })
    };
    const createClient = (epoch) => {
        const client = new SxClient('http://localhost:1', {}, { reliable: { id: 'persisted-cursor' } });
        client.useIndexedDB = true;
        client.db = { transaction: () => ({ objectStore: () => store }) };
        client.reliableServerEpoch = epoch;
        return client;
    };
    const first = createClient('first-history');
    await first._prepareReliableRoom('room', 0);
    await first._saveReliableCursor('room', 7);

    const recreated = createClient('second-history');
    const previous = await recreated._prepareReliableRoom('room');
    assert.equal(previous.lastSeq, 7);
    assert.equal(previous.epoch, 'first-history');
    await recreated._prepareReliableRoom('room', 0);
    await recreated._saveReliableCursor('room', 1);
    assert.deepEqual(await recreated._loadReliableCursor('room'), { seq: 1, epoch: 'second-history' });
});

it('drains a complete burst without replay while the first handler is busy', { timeout: timeoutMs }, async (t) => {
    const test = await fixture(t);
    const { sx, port } = await test.start();
    sx.reliable.maxMessagesPerRoom = 2;
    const client = test.client(port, false);
    const received = [];
    const requests = [];
    const gate = Promise.withResolvers();
    await client.connect();
    client.socket.onAnyOutgoing((event, message) => requests.push(message.meta.type));
    client.onMessage('feed', async (value) => {
        received.push(value);
        if (value === 1) await gate.promise;
    });
    await client.join('room');
    await sx.to('room').send('feed', 1);
    await waitFor(() => received.length === 1);
    for (let n = 2; n <= 5; n++) await sx.to('room').send('feed', n);
    const state = client.reliableRooms.get('room');
    await waitFor(() => state.buffer.has(5));
    await state.replayPromise;
    gate.resolve();
    await state.processing;
    assert.deepEqual(received, [1, 2, 3, 4, 5]);
    assert.deepEqual(requests, ['sx_join']);
});

it('renumbers unsent commands on the first connection of a recreated client', { timeout: timeoutMs }, async (t) => {
    const test = await fixture(t);
    const { sx, port } = await test.start();
    sx.onMessage('echo', (data, socket, meta) => [data, meta.seq]);
    const first = test.client(port);
    await first.connect();
    assert.deepEqual(await first.send('echo', 'a'), ['a', 1]);
    first.disconnect();
    const second = test.client(port);
    const queued = second.send('echo', 'b');
    const [, result] = await Promise.all([second.connect(), queued]);
    assert.deepEqual(result, ['b', 2]);
    assert.deepEqual(await second.send('echo', 'c'), ['c', 3]);
});

it('does not rejoin a room left while disconnected', { timeout: timeoutMs }, async (t) => {
    const test = await fixture(t);
    const { sx, port } = await test.start();
    const client = test.client(port, false);
    await client.connect();
    await client.join('room');
    client.disconnect();
    const leaving = client.leave('room');
    await Promise.all([client.connect(), leaving]);
    assert.equal(client.joinedRooms.has('room'), false);
    assert.equal(sx.io.sockets.sockets.get(client.socket.id).rooms.has('room'), false);
});

it('shares concurrent connection attempts and closes the only socket', { timeout: timeoutMs }, async (t) => {
    const test = await fixture(t);
    const { sx, port } = await test.start();
    const client = test.client(port);
    await Promise.all([client.connect(), client.connect()]);
    assert.equal(sx.io.sockets.sockets.size, 1);
    client.disconnect();
    await waitFor(() => sx.io.sockets.sockets.size === 0);
});

it('cancels connect before the socket is created and permits a new connection', { timeout: timeoutMs }, async (t) => {
    const test = await fixture(t);
    const { sx, port } = await test.start();
    const client = test.client(port);
    const connecting = client.connect();
    client.disconnect();
    await assert.rejects(connecting, /cancel/i);
    assert.equal(client.socket, null);
    await client.connect();
    assert.equal(sx.io.sockets.sockets.size, 1);
});

it('rejects a normal send if the transport closes before its ACK without a timeout', { timeout: timeoutMs }, async (t) => {
    const test = await fixture(t);
    const { sx, port } = await test.start();
    const client = test.client(port, false);
    sx.onMessage('drop', (data, socket) => socket.conn.close());
    sx.onMessage('echo', (data) => data);
    await client.connect();
    await assert.rejects(client.send('drop', {}, { timeout: 0 }), /disconnect/i);
    await client.connect();
    assert.equal(await client.send('echo', 'next'), 'next');
});
