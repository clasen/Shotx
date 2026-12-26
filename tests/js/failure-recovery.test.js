import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import SxServer from 'shotx/server';
import SxClient from 'shotx/client';

const testTimeout = { timeout: 5000 };

async function waitFor(check) {
    const deadline = Date.now() + 2000;
    while (!check()) {
        assert.ok(Date.now() < deadline, 'timed out waiting for condition');
        await delay(5);
    }
}

function defer() {
    let resolve;
    const promise = new Promise((resolvePromise) => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'shotx-recovery-'));
    const servers = [];
    const clients = [];
    t.after(async () => {
        for (const client of clients) client.disconnect();
        for (const server of servers) await server.close();
        await rm(directory, { recursive: true, force: true });
    });
    return {
        async start({ port = 0, handler, ...options } = {}) {
            const httpServer = createServer(handler);
            const sx = new SxServer(httpServer, {}, { path: directory, ...options });
            let closed = false;
            const server = {
                sx,
                httpServer,
                async close() {
                    if (closed) return;
                    closed = true;
                    await new Promise((resolve) => sx.io.close(resolve));
                    await sx.store.flush();
                }
            };
            servers.push(server);
            await new Promise((resolve) => httpServer.listen(port, '127.0.0.1', resolve));
            server.port = httpServer.address().port;
            return server;
        },
        client(port, { id, ...opts } = {}) {
            const client = new SxClient(`http://127.0.0.1:${port}`, {
                transports: ['websocket'],
                reconnectionDelay: 20,
                reconnectionDelayMax: 40,
                ...opts
            }, { reliable: { enabled: id !== undefined, id } });
            clients.push(client);
            return client;
        }
    };
}

function watchProcessFailures(t) {
    const failures = [];
    const record = (error) => failures.push(error);
    process.on('unhandledRejection', record);
    process.on('uncaughtException', record);
    t.after(() => {
        process.off('unhandledRejection', record);
        process.off('uncaughtException', record);
    });
    return failures;
}

describe('room history replaced while a handler runs', function () {
    for (const outcome of ['resolves', 'rejects']) {
        it(`delivers the whole new history when the old handler ${outcome}`, testTimeout, async (t) => {
            const test = await fixture(t);
            const first = await test.start({ reliable: { enabled: true, storage: 'memory' } });
            const client = test.client(first.port);
            const gate = defer();
            const blocked = defer();
            const received = [];
            const resyncs = [];
            await client.connect('token');
            client.onMessage('sx_resync_required', (data) => resyncs.push(data.reason));
            client.onMessage('feed', async (data) => {
                if (data === 'old3') {
                    blocked.resolve();
                    await gate.promise;
                    if (outcome === 'rejects') throw new Error('handler failed');
                }
                received.push(data);
            });
            await client.join('room');
            for (const data of ['old1', 'old2', 'old3']) await first.sx.to('room').send('feed', data);
            await blocked.promise;
            await first.close();

            const second = await test.start({ port: first.port, reliable: { enabled: true, storage: 'memory' } });
            await waitFor(() => resyncs.length === 1);
            for (const data of ['new1', 'new2', 'new3']) await second.sx.to('room').send('feed', data);
            await waitFor(() => client.reliableRooms.get('room').buffer.size === 3);
            gate.resolve();
            await waitFor(() => received.includes('new3'));
            await second.sx.to('room').send('feed', 'new4');
            await waitFor(() => received.includes('new4'));

            const finished = outcome === 'resolves' ? ['old1', 'old2', 'old3'] : ['old1', 'old2'];
            assert.deepEqual(received, [...finished, 'new1', 'new2', 'new3', 'new4']);
            assert.equal(client.reliableRooms.get('room').buffer.size, 0);
            assert.deepEqual(resyncs, ['server_restarted']);
        });
    }
});

describe('reliable client responses that cannot be stored', function () {
    for (const storage of ['memory', 'disk']) {
        it(`acknowledges an unserializable result as an error (${storage})`, testTimeout, async (t) => {
            const test = await fixture(t);
            const server = await test.start({ reliable: { storage } });
            let runs = 0;
            server.sx.onMessage('bigint', () => {
                runs += 1;
                return 1n;
            });
            server.sx.onMessage('echo', (data) => data);
            const client = test.client(server.port, { id: 'client' });
            const neighbor = test.client(server.port, { id: 'neighbor' });
            await Promise.all([client.connect('token'), neighbor.connect('token')]);

            const [failed, echoed] = await Promise.allSettled([client.send('bigint'), neighbor.send('echo', 'ok')]);

            assert.equal(failed.status, 'rejected');
            assert.equal(failed.reason.code, 2004);
            assert.match(failed.reason.message, /BigInt/);
            assert.equal(runs, 1);
            assert.deepEqual(echoed, { status: 'fulfilled', value: 'ok' });
            assert.equal(await client.send('echo', 'after'), 'after');
        });
    }

    it('retries a failed save without running the handler again', testTimeout, async (t) => {
        const test = await fixture(t);
        const server = await test.start({ reliable: { storage: 'disk' } });
        let runs = 0;
        server.sx.onMessage('count', () => ++runs);
        const client = test.client(server.port, { id: 'client' });
        await client.connect('token');
        const append = server.sx.reliableStore.append;
        let failures = 2;
        server.sx.reliableStore.append = function (...args) {
            if (failures > 0) {
                failures -= 1;
                return Promise.reject(new Error('write failed'));
            }
            return append.apply(this, args);
        };

        assert.equal(await client.send('count'), 1);
        assert.equal(failures, 0);
        assert.equal(runs, 1);
        assert.equal((await server.sx.reliableStore.read('clients', JSON.stringify([null, 'client']))).nextSeq, 2);
        assert.equal(await client.send('count'), 2);
        assert.equal(server.sx.unsavedClientResponses.size, 0);
    });

    it('stops waiting to retry when the client disconnects', testTimeout, async (t) => {
        const test = await fixture(t);
        const server = await test.start({ reliable: { storage: 'disk' } });
        server.sx.onMessage('echo', (data) => data);
        const client = test.client(server.port, { id: 'client', reconnectionDelay: 60_000, reconnectionDelayMax: 60_000 });
        await client.connect('token');
        const { append } = server.sx.reliableStore;
        let failed = false;
        server.sx.reliableStore.append = async () => {
            server.sx.reliableStore.append = append;
            failed = true;
            throw new Error('write failed');
        };
        const sent = client.send('echo', 'ok');
        await waitFor(() => failed);
        await delay(50);
        client.disconnect();
        await waitFor(() => client.reliableOutboundFlush === null);
        await client.connect('token');
        assert.equal(await sent, 'ok');
    });
});

describe('connect settles on terminal failures', function () {
    it('rejects when the server disconnects during initialization and can connect again', testTimeout, async (t) => {
        const test = await fixture(t);
        const server = await test.start();
        const client = test.client(server.port, { id: 'client' });
        const { read } = server.sx.reliableStore;
        server.sx.reliableStore.read = async () => {
            server.sx.reliableStore.read = read;
            throw new Error('state unavailable');
        };
        await assert.rejects(client.connect('token'), /io server disconnect/);
        await client.connect('token');
        assert.equal(client.isConnected, true);
    });

    it('reports why the client itself rejected the negotiation', testTimeout, async (t) => {
        const test = await fixture(t);
        const server = await test.start();
        server.sx.onMessage('echo', (data) => data);
        const client = test.client(server.port, { id: 'client' });
        await client.connect('token');
        await client.send('echo', 1);
        client.disconnect();
        server.sx.reliableStore.histories.clients.clear();
        await assert.rejects(client.connect('token'), { code: 'RELIABLE_RESYNC_REQUIRED' });

        server.sx.io.use((socket, next) => {
            socket.reliableClientEnabled = false;
            next();
        });
        await assert.rejects(test.client(server.port, { id: 'other' }).connect('token'), { code: 'RELIABLE_UNSUPPORTED' });
    });

    for (const opts of [{ reconnection: false }, { reconnectionAttempts: 2 }]) {
        it(`rejects an unreachable server with ${JSON.stringify(opts)}`, testTimeout, async (t) => {
            const test = await fixture(t);
            const server = await test.start();
            await server.close();
            const client = test.client(server.port, opts);
            await assert.rejects(client.connect('token'), { message: 'websocket error' });

            await test.start({ port: server.port });
            await client.connect('token');
            assert.equal(client.isConnected, true);
        });
    }

    it('keeps waiting while Socket.IO is still reconnecting', testTimeout, async (t) => {
        const test = await fixture(t);
        const server = await test.start();
        await server.close();
        const client = test.client(server.port);
        const connecting = client.connect('token');
        await delay(100);
        await test.start({ port: server.port });
        await connecting;
        assert.equal(client.isConnected, true);
    });
});

describe('auto404', function () {
    const status = async (server, path) => {
        const response = await fetch(`http://127.0.0.1:${server.port}${path}`, { headers: { connection: 'close' } });
        await response.arrayBuffer();
        return response.status;
    };
    const ok = (req, res) => res.writeHead(200).end('ok');

    it('answers 404 when nothing else handles requests', testTimeout, async (t) => {
        const test = await fixture(t);
        assert.equal(await status(await test.start(), '/health'), 404);
    });

    for (const [name, handler] of [['sync', ok], ['async', (req, res) => setTimeout(ok, 10, req, res)]]) {
        it(`leaves requests to an existing ${name} handler`, testTimeout, async (t) => {
            const failures = watchProcessFailures(t);
            const test = await fixture(t);
            assert.equal(await status(await test.start({ handler }), '/health'), 200);
            await delay(20);
            assert.deepEqual(failures, []);
        });

        it(`leaves requests to a ${name} handler added later`, testTimeout, async (t) => {
            const failures = watchProcessFailures(t);
            const test = await fixture(t);
            const server = await test.start();
            server.httpServer.on('request', handler);
            assert.equal(await status(server, '/health'), 200);
            await delay(20);
            assert.deepEqual(failures, []);
        });
    }
});

describe('offline room persistence failures', function () {
    it('rejects the returned promise without raising an unhandled rejection', testTimeout, async (t) => {
        const failures = watchProcessFailures(t);
        const test = await fixture(t);
        const server = await test.start();

        server.sx.to('room').send('notice', 1n);
        await assert.rejects(server.sx.to('room').send('notice', 1n), /BigInt/);
        await delay(20);

        assert.deepEqual(failures, []);
        await server.sx.to('room').send('notice', 'ok');
        assert.deepEqual((await server.sx.store.readOffline('room')).map(({ data }) => data), ['ok']);
    });
});
