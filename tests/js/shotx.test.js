import { createServer } from 'http';
import { resolve as resolvePath } from 'node:path';
import { describe, it, before, after } from 'node:test';
import assert from 'assert';
import { SxServer } from 'shotx';
import SxClient from 'shotx/client';

// ============ Helper ============

function createTestServer(serverOpts = {}, sxOpts = {}) {
    return new Promise((resolve) => {
        const httpServer = createServer();
        const sxServer = new SxServer(httpServer, serverOpts, {
            debug: 'none',
            path: resolvePath(import.meta.dirname, '..', 'db'),
            ...sxOpts
        });
        httpServer.listen(0, () => {
            const port = httpServer.address().port;
            resolve({ httpServer, sxServer, port });
        });
    });
}

function createTestClient(port, clientOpts = {}, sxOpts = {}) {
    return new SxClient(`http://localhost:${port}`, {
        reconnection: false,
        ...clientOpts
    }, { debug: 'none', ...sxOpts });
}

function cleanup(httpServer, client) {
    return new Promise((resolve) => {
        if (client) client.disconnect();
        if (httpServer) {
            httpServer.close(() => resolve());
        } else {
            resolve();
        }
    });
}

async function waitFor(predicate, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) {
            throw new Error('Timed out waiting for condition');
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

// ============ Tests ============

describe('SxServer', function () {

    describe('constructor', function () {
        it('should throw if no HTTP server is provided', function () {
            assert.throws(() => new SxServer(), /HTTP\(s\) server must be provided/);
        });

        it('should require an absolute persistence path', function () {
            const httpServer = createServer();
            assert.throws(() => new SxServer(httpServer), /path must be an absolute directory path/);
            assert.throws(
                () => new SxServer(httpServer, {}, { path: 'db' }),
                /path must be an absolute directory path/
            );
        });

        it('should create server with valid HTTP server', async function () {
            const { httpServer, sxServer } = await createTestServer();
            assert.ok(sxServer.io);
            assert.ok(sxServer.messageHandlers instanceof Map);
            assert.strictEqual(sxServer.reliable.enabled, false);
            await cleanup(httpServer);
        });
    });

    describe('setAuthHandler', function () {
        it('should throw if handler is not a function', async function () {
            const { httpServer, sxServer } = await createTestServer();
            assert.throws(() => sxServer.setAuthHandler('not a function'), /must be a function/);
            await cleanup(httpServer);
        });

        it('should set and return this for chaining', async function () {
            const { httpServer, sxServer } = await createTestServer();
            const result = sxServer.setAuthHandler(() => ({}));
            assert.strictEqual(result, sxServer);
            await cleanup(httpServer);
        });
    });

    describe('onMessage', function () {
        it('should throw if route is not a string', async function () {
            const { httpServer, sxServer } = await createTestServer();
            assert.throws(() => sxServer.onMessage(123, () => { }), /Invalid parameters/);
            await cleanup(httpServer);
        });

        it('should throw if handler is not a function', async function () {
            const { httpServer, sxServer } = await createTestServer();
            assert.throws(() => sxServer.onMessage('route', 'not a function'), /Invalid parameters/);
            await cleanup(httpServer);
        });

        it('should register handler and return this for chaining', async function () {
            const { httpServer, sxServer } = await createTestServer();
            const handler = async () => ({ ok: true });
            const result = sxServer.onMessage('test', handler);
            assert.strictEqual(result, sxServer);
            assert.strictEqual(sxServer.messageHandlers.get('test'), handler);
            await cleanup(httpServer);
        });
    });
});

describe('SxClient', function () {

    describe('constructor', function () {
        it('should set default values', function () {
            const client = new SxClient();
            assert.strictEqual(client.url, 'http://localhost:3000');
            assert.strictEqual(client.timeout, 0);
            assert.strictEqual(client.isConnected, false);
            assert.strictEqual(client.reliable.enabled, false);
            assert.ok(Array.isArray(client.offlineQueue));
            assert.strictEqual(client.offlineQueue.length, 0);
        });

        it('should accept custom url and timeout', function () {
            const client = new SxClient('http://example.com:8080', {}, { timeout: 5000 });
            assert.strictEqual(client.url, 'http://example.com:8080');
            assert.strictEqual(client.timeout, 5000);
        });
    });
});

describe('Auth Flow', function () {
    let httpServer, sxServer, port;

    before(async function () {
        ({ httpServer, sxServer, port } = await createTestServer());
        sxServer.setAuthHandler(async (token) => {
            if (token === 'valid') return { userId: 'user123' };
            if (token === 'throws') throw new Error('Authentication unavailable');
            return null;
        });
    });

    after(async function () {
        await cleanup(httpServer);
    });

    it('should connect with valid token and receive auth data', async function () {
        const client = createTestClient(port);
        const auth = await client.connect('valid');
        assert.deepStrictEqual(auth, { userId: 'user123' });
        assert.strictEqual(client.isConnected, true);
        client.disconnect();
    });

    for (const [token, error] of [['invalid', 'AUTH_FAIL'], ['', 'AUTH_NULL'], ['throws', 'AUTH_ERROR']]) {
        it(`rejects connect with ${error} without a caller timeout`, { timeout: 2000 }, async function (t) {
            const client = createTestClient(port);
            t.after(() => client.disconnect());
            await assert.rejects(() => client.connect(token), { message: error });
            assert.strictEqual(client.isConnected, false);
        });
    }

});

describe('Message Routing', function () {
    let httpServer, sxServer, port, client;

    before(async function () {
        ({ httpServer, sxServer, port } = await createTestServer());

        sxServer.onMessage('test_route', async (data) => {
            return { echo: data, status: 'ok' };
        });

        sxServer.onMessage('error_route', async () => {
            throw new Error('Handler exploded');
        });

        client = createTestClient(port);
        await client.connect('any-token');
    });

    after(async function () {
        await cleanup(httpServer, client);
    });

    it('should route message to registered handler and return data', async function () {
        const result = await client.send('test_route', { hello: 'world' });
        assert.deepStrictEqual(result, { echo: { hello: 'world' }, status: 'ok' });
    });

    it('should return error 2003 for unknown route', async function () {
        await assert.rejects(
            () => client.send('nonexistent_route', {}),
            (err) => {
                assert.ok(err.message.includes('Unknown message type'));
                return true;
            }
        );
    });

    it('should return error 2004 when handler throws', async function () {
        await assert.rejects(
            () => client.send('error_route', {}),
            (err) => {
                assert.ok(err.message.includes('Handler exploded'));
                return true;
            }
        );
    });

    it('should handle multiple sequential messages', async function () {
        for (let i = 0; i < 5; i++) {
            const result = await client.send('test_route', { count: i });
            assert.strictEqual(result.echo.count, i);
            assert.strictEqual(result.status, 'ok');
        }
    });

    it('should process messages emitted without an ACK callback', async function () {
        const { io } = await import('socket.io-client');
        const handled = [];
        sxServer.onMessage('no_ack_route', async (data) => {
            handled.push(data);
            return { ok: true };
        });

        const rejections = [];
        const onRejection = (reason) => rejections.push(reason);
        process.on('unhandledRejection', onRejection);

        const raw = io(`http://localhost:${port}`, {
            reconnection: false,
            path: '/shotx/',
            auth: { token: 'any-token' }
        });

        try {
            await new Promise((resolve, reject) => {
                raw.on('connect', resolve);
                raw.on('connect_error', reject);
            });

            // Valid message without ACK: the handler must still run.
            raw.emit('message', { meta: { type: 'no_ack_route' }, data: { hello: 'no-ack' } });
            // Invalid message without ACK: there is no ACK to report the error on.
            raw.emit('message', 'not-an-object');

            await waitFor(() => handled.length === 1);

            // The server and the existing connection must keep working.
            const result = await client.send('test_route', { after: 'no-ack' });
            assert.deepStrictEqual(result, { echo: { after: 'no-ack' }, status: 'ok' });
            assert.deepStrictEqual(rejections, []);
        } finally {
            process.off('unhandledRejection', onRejection);
            raw.disconnect();
        }
    });
});

describe('Timeout', function () {

    describe('connect timeout', function () {
        it('should timeout when server does not respond in time', async function () {
            // Connect to a port that is not listening
            const client = new SxClient('http://localhost:1', {
                reconnection: false,
            }, { debug: 'none' });

            await assert.rejects(
                () => client.connect('token', { timeout: 500 }),
                (err) => {
                    assert.ok(err.message.includes('TIMEOUT'));
                    assert.ok(err.message.includes('connect'));
                    assert.ok(err.message.includes('500ms'));
                    return true;
                }
            );
            client.disconnect();
        });
    });

    describe('send timeout (per-call)', function () {
        let httpServer, sxServer, port, client;

        before(async function () {
            ({ httpServer, sxServer, port } = await createTestServer());

            // Handler that takes 2 seconds to respond
            sxServer.onMessage('slow_route', async (data) => {
                await new Promise((r) => setTimeout(r, 2000));
                return { done: true };
            });

            sxServer.onMessage('fast_route', async (data) => {
                return { fast: true };
            });

            client = createTestClient(port);
            await client.connect('token');
        });

        after(async function () {
            await cleanup(httpServer, client);
        });

        it('should timeout when server handler is too slow', async function () {
            await assert.rejects(
                () => client.send('slow_route', {}, { timeout: 200 }),
                (err) => {
                    assert.ok(err.message.includes('TIMEOUT'));
                    assert.ok(err.message.includes('200ms'));
                    return true;
                }
            );
        });

        it('should NOT timeout when response is fast enough', async function () {
            const result = await client.send('fast_route', {}, { timeout: 2000 });
            assert.deepStrictEqual(result, { fast: true });
        });
    });

    describe('send timeout (global default)', function () {
        let httpServer, sxServer, port, client;

        before(async function () {
            ({ httpServer, sxServer, port } = await createTestServer());

            sxServer.onMessage('slow_route', async () => {
                await new Promise((r) => setTimeout(r, 2000));
                return { done: true };
            });

            // Client with global timeout of 300ms
            client = createTestClient(port, {}, { timeout: 300 });
            await client.connect('token');
        });

        after(async function () {
            await cleanup(httpServer, client);
        });

        it('should apply global timeout from constructor', async function () {
            await assert.rejects(
                () => client.send('slow_route', {}),
                (err) => {
                    assert.ok(err.message.includes('TIMEOUT'));
                    assert.ok(err.message.includes('300ms'));
                    return true;
                }
            );
        });
    });

    describe('per-call timeout overrides global', function () {
        let httpServer, sxServer, port, client;

        before(async function () {
            ({ httpServer, sxServer, port } = await createTestServer());

            sxServer.onMessage('slow_route', async () => {
                await new Promise((r) => setTimeout(r, 2000));
                return { done: true };
            });

            // Client with global timeout of 5000ms (generous)
            client = createTestClient(port, {}, { timeout: 5000 });
            await client.connect('token');
        });

        after(async function () {
            await cleanup(httpServer, client);
        });

        it('should use per-call timeout instead of global', async function () {
            await assert.rejects(
                () => client.send('slow_route', {}, { timeout: 200 }),
                (err) => {
                    assert.ok(err.message.includes('TIMEOUT'));
                    assert.ok(err.message.includes('200ms'));
                    return true;
                }
            );
        });
    });
});

describe('Offline Queue', function () {
    let httpServer, sxServer, port;

    before(async function () {
        ({ httpServer, sxServer, port } = await createTestServer());

        sxServer.onMessage('queued_route', async (data) => {
            return { received: data };
        });
    });

    after(async function () {
        await cleanup(httpServer);
    });

    it('should queue messages when client is offline', function () {
        const client = createTestClient(port);
        // Don't connect - client is offline
        assert.strictEqual(client.isConnected, false);

        // send returns a promise that will resolve when reconnected
        const promise = client.send('queued_route', { msg: 'queued1' });
        assert.strictEqual(client.offlineQueue.length, 1);

        // Queue a second message
        client.send('queued_route', { msg: 'queued2' });
        assert.strictEqual(client.offlineQueue.length, 2);

        client.disconnect();
    });

    it('should process queued messages after connecting', async function () {
        const client = createTestClient(port);

        // Queue messages while offline
        const p1 = client.send('queued_route', { msg: 'q1' });
        const p2 = client.send('queued_route', { msg: 'q2' });
        assert.strictEqual(client.offlineQueue.length, 2);

        // Now connect - queue should be processed
        await client.connect('token');

        const [r1, r2] = await Promise.all([p1, p2]);
        assert.deepStrictEqual(r1, { received: { msg: 'q1' } });
        assert.deepStrictEqual(r2, { received: { msg: 'q2' } });
        assert.strictEqual(client.offlineQueue.length, 0);

        client.disconnect();
    });

    it('should keep a persisted message until its ACK and delete only that message', async function () {
        const client = createTestClient(port);
        client.useIndexedDB = true;

        // Minimal storage stub: stable IDs and a spy for deletions.
        const persisted = new Map();
        let nextId = 1;
        client._saveMessageToIndexedDB = async (message) => {
            const id = nextId++;
            persisted.set(id, message);
            return id;
        };
        const deletedIds = [];
        client._deletePersistedMessage = async (id) => {
            deletedIds.push(id);
            persisted.delete(id);
        };

        let releaseHandler;
        const handlerRelease = new Promise((resolve) => { releaseHandler = resolve; });
        let markHandlerStarted;
        const handlerStarted = new Promise((resolve) => { markHandlerStarted = resolve; });
        sxServer.onMessage('slow_queued_route', async (data) => {
            markHandlerStarted();
            await handlerRelease;
            return { received: data };
        });

        const firstSend = client.send('slow_queued_route', { msg: 'first' });
        await waitFor(() => persisted.size === 1);
        const firstId = [...persisted.keys()][0];

        try {
            // Connecting must not wait for the delayed ACK.
            await client.connect('token');
            await handlerStarted;

            // The handler is still waiting, so the persisted message must survive.
            assert.strictEqual(persisted.has(firstId), true);
            assert.deepStrictEqual(deletedIds, []);

            // A second instance left its own pending message in the same storage.
            persisted.set(99, { eventName: 'queued_route', data: { msg: 'other' }, meta: {} });

            releaseHandler();
            assert.deepStrictEqual(await firstSend, { received: { msg: 'first' } });

            assert.deepStrictEqual(deletedIds, [firstId]);
            assert.deepStrictEqual([...persisted.keys()], [99]);
            assert.strictEqual(client.offlineQueue.length, 0);
        } finally {
            releaseHandler();
            client.disconnect();
        }
    });
});

describe('Rooms', function () {
    let httpServer, sxServer, port, client;

    before(async function () {
        ({ httpServer, sxServer, port } = await createTestServer());
        client = createTestClient(port);
        await client.connect('token');
    });

    after(async function () {
        await cleanup(httpServer, client);
    });

    it('should join a room successfully', async function () {
        await client.join('test-room');
        assert.ok(client.joinedRooms.has('test-room'));
    });

    it('should receive messages sent to joined room', async function () {
        const received = new Promise((resolve) => {
            client.onMessage('room_msg', (data) => {
                resolve(data);
            });
        });

        // Small delay to ensure handler is registered
        await new Promise((r) => setTimeout(r, 50));

        sxServer.to('test-room').send('room_msg', { hello: 'room' });

        const data = await received;
        assert.deepStrictEqual(data, { hello: 'room' });
    });

    it('should leave a room successfully', async function () {
        await client.leave('test-room');
        assert.ok(!client.joinedRooms.has('test-room'));
    });

    it('should NOT receive messages after leaving room', async function () {
        let received = false;

        client.onMessage('room_msg_after_leave', () => {
            received = true;
        });

        await new Promise((r) => setTimeout(r, 50));

        sxServer.to('test-room').send('room_msg_after_leave', { should: 'not arrive' });

        // Wait a bit to confirm no message arrives
        await new Promise((r) => setTimeout(r, 200));
        assert.strictEqual(received, false);
    });
});

describe('Room persistence across client recreation', function () {
    let httpServer, sxServer, port;

    before(async function () {
        ({ httpServer, sxServer, port } = await createTestServer());
    });

    after(async function () {
        await cleanup(httpServer);
    });

    it('should deliver every numbered message after closing and recreating a client', async function () {
        const room = `reconnect-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const received = [];
        let client = createTestClient(port);

        await client.connect('token');
        client.onMessage('numbered_message', ({ number }) => received.push(number));
        await client.join(room);

        sxServer.to(room).send('numbered_message', { number: 1 });
        sxServer.to(room).send('numbered_message', { number: 2 });
        await new Promise((resolve) => setTimeout(resolve, 50));

        client.disconnect();
        await new Promise((resolve) => setTimeout(resolve, 50));

        sxServer.to(room).send('numbered_message', { number: 3 });
        sxServer.to(room).send('numbered_message', { number: 4 });
        sxServer.to(room).send('numbered_message', { number: 5 });

        // Recreate the whole client, as a browser does after closing and reopening a tab.
        client = createTestClient(port);
        await client.connect('token');
        client.onMessage('numbered_message', ({ number }) => received.push(number));
        await client.join(room);
        await new Promise((resolve) => setTimeout(resolve, 100));

        assert.deepStrictEqual(received, [1, 2, 3, 4, 5]);
        client.disconnect();
    });
});

describe('Reliable delivery', function () {
    const reliable = {
        enabled: true,
        retentionMs: 60_000,
        maxMessagesPerRoom: 100,
        identity: () => 'test-principal',
        storage: 'disk'
    };

    const createReliableClient = (port, id) => createTestClient(
        port,
        {},
        { reliable: id === undefined ? { enabled: true } : { enabled: true, id } }
    );

    async function runImmediateDisconnectStress(sxServer, client, room) {
        const received = [];
        const deliveredWhileConnected = [1];
        const disconnectCycles = 5;
        const messagesPerDisconnect = 20;
        let nextNumber = 1;

        await client.connect('token');
        client.onMessage('numbered', ({ number }) => received.push(number));
        await client.join(room);
        await sxServer.to(room).send('numbered', { number: nextNumber });
        await waitFor(() => received.at(-1) === nextNumber);

        for (let cycle = 0; cycle < disconnectCycles; cycle += 1) {
            client.disconnect();

            const staleRoom = sxServer.io.sockets.adapter.rooms.get(room);
            assert.strictEqual(staleRoom?.size, 1);

            const sends = [];
            for (let index = 0; index < messagesPerDisconnect; index += 1) {
                nextNumber += 1;
                sends.push(sxServer.to(room).send('numbered', { number: nextNumber }));
            }
            await Promise.all(sends);
            await waitFor(() => !sxServer.io.sockets.adapter.rooms.has(room));

            await client.connect('token');
            nextNumber += 1;
            deliveredWhileConnected.push(nextNumber);
            await sxServer.to(room).send('numbered', { number: nextNumber });
            await waitFor(() => received.at(-1) === nextNumber, 5000);
        }

        return { received, deliveredWhileConnected, lastNumber: nextNumber };
    }

    async function runClientToServerDisconnectStress(sxServer, client, { expectReliable }) {
        const handled = [];
        const deliveredWhileConnected = [1];
        const disconnectCycles = 5;
        const messagesPerDisconnect = 20;
        let nextNumber = 1;

        sxServer.onMessage('client-numbered', ({ number }) => {
            handled.push(number);
            return number;
        });
        await client.connect('token');
        await client.send('client-numbered', { number: nextNumber });

        for (let cycle = 0; cycle < disconnectCycles; cycle += 1) {
            const serverSocket = [...sxServer.io.sockets.sockets.values()][0];
            serverSocket.conn.close();
            assert.strictEqual(client.isConnected, true);

            const deliveries = [];
            for (let index = 0; index < messagesPerDisconnect; index += 1) {
                nextNumber += 1;
                deliveries.push(client.send('client-numbered', { number: nextNumber }));
            }
            const results = Promise.allSettled(deliveries);
            await waitFor(() => !client.isConnected);
            await client.connect('token');
            for (const result of await results) {
                if (expectReliable) assert.strictEqual(result.status, 'fulfilled');
                else if (result.status === 'rejected') assert.match(result.reason.message, /disconnect/i);
            }

            nextNumber += 1;
            deliveredWhileConnected.push(nextNumber);
            await client.send('client-numbered', { number: nextNumber });
            await waitFor(() => handled.at(-1) === nextNumber, 5000);
        }

        return { handled, deliveredWhileConnected, lastNumber: nextNumber };
    }

    it('loses messages during repeated immediate disconnect races without reliable mode', async function () {
        const { httpServer, sxServer, port } = await createTestServer();
        const room = `normal-disconnect-stress-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const client = createTestClient(port);

        const result = await runImmediateDisconnectStress(sxServer, client, room);
        assert.deepStrictEqual(result.received, result.deliveredWhileConnected);
        assert.ok(result.received.length < result.lastNumber);

        await cleanup(httpServer, client);
    });

    it('replays every message in order during the same disconnect stress with reliable mode', async function () {
        const { httpServer, sxServer, port } = await createTestServer({}, { reliable });
        const room = `reliable-disconnect-stress-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const client = createReliableClient(port, 'disconnect-stress-client');

        const result = await runImmediateDisconnectStress(sxServer, client, room);
        assert.deepStrictEqual(
            result.received,
            Array.from({ length: result.lastNumber }, (_, index) => index + 1)
        );

        await sxServer.db.del('sxReliableRooms', room);
        await cleanup(httpServer, client);
    });

    it('loses client messages when the server transport closes at the wrong moment without reliable mode', async function () {
        const { httpServer, sxServer, port } = await createTestServer();
        const client = createTestClient(port);

        const result = await runClientToServerDisconnectStress(sxServer, client, { expectReliable: false });
        assert.ok(result.deliveredWhileConnected.every((number) => result.handled.includes(number)));
        assert.ok(result.handled.length < result.lastNumber);

        await cleanup(httpServer, client);
    });

    it('replays every client message in order after the same server disconnect stress with reliable mode', async function () {
        const { httpServer, sxServer, port } = await createTestServer({}, { reliable });
        const clientId = 'client-disconnect-stress';
        const client = createReliableClient(port, clientId);

        const result = await runClientToServerDisconnectStress(sxServer, client, { expectReliable: true });
        assert.deepStrictEqual(
            result.handled,
            Array.from({ length: result.lastNumber }, (_, index) => index + 1)
        );

        await sxServer.db.del('sxReliableClients', JSON.stringify(['test-principal', clientId]));
        await cleanup(httpServer, client);
    });

    it('enables reliable delivery only from server to client', async function () {
        const { httpServer, sxServer, port } = await createTestServer({}, {
            reliable: { enabled: true, storage: 'disk' }
        });
        const room = `server-to-client-only-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const client = createTestClient(port);

        const roomResult = await runImmediateDisconnectStress(sxServer, client, room);
        assert.deepStrictEqual(
            roomResult.received,
            Array.from({ length: roomResult.lastNumber }, (_, index) => index + 1)
        );

        const clientResult = await runClientToServerDisconnectStress(sxServer, client, { expectReliable: false });
        assert.ok(clientResult.deliveredWhileConnected.every((number) => clientResult.handled.includes(number)));
        assert.ok(clientResult.handled.length < clientResult.lastNumber);

        await sxServer.db.del('sxReliableRooms', room);
        await cleanup(httpServer, client);
    });

    it('enables reliable delivery only from client to server', async function () {
        const { httpServer, sxServer, port } = await createTestServer();
        const clientId = 'client-to-server-only';
        const client = createReliableClient(port, clientId);

        const clientResult = await runClientToServerDisconnectStress(sxServer, client, { expectReliable: true });
        assert.deepStrictEqual(
            clientResult.handled,
            Array.from({ length: clientResult.lastNumber }, (_, index) => index + 1)
        );

        const room = `client-to-server-only-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const roomResult = await runImmediateDisconnectStress(sxServer, client, room);
        assert.deepStrictEqual(roomResult.received, roomResult.deliveredWhileConnected);
        assert.ok(roomResult.received.length < roomResult.lastNumber);

        await sxServer.db.del('sxReliableClients', JSON.stringify([null, clientId]));
        await cleanup(httpServer, client);
    });

    it('deduplicates a client message when the server processes it but the acknowledgement is lost', async function () {
        const { httpServer, sxServer, port } = await createTestServer({}, { reliable });
        const clientId = 'lost-ack-client';
        const client = createReliableClient(port, clientId);
        let executions = 0;

        sxServer.onMessage('commit-once', ({ value }, socket) => {
            executions += 1;
            if (executions === 1) {
                socket.conn.close();
            }
            return { value, executions };
        });
        await client.connect('token');

        const delivery = client.send('commit-once', { value: 'saved' });
        await waitFor(() => executions === 1 && !client.isConnected);
        await client.connect('token');

        assert.deepStrictEqual(await delivery, { value: 'saved', executions: 1 });
        assert.strictEqual(executions, 1);

        await sxServer.db.del('sxReliableClients', JSON.stringify(['test-principal', clientId]));
        await cleanup(httpServer, client);
    });

    it('acknowledges a handler error once and continues with the next client sequence', async function () {
        const { httpServer, sxServer, port } = await createTestServer({}, { reliable });
        const clientId = 'handler-error-client';
        const client = createReliableClient(port, clientId);
        let executions = 0;

        sxServer.onMessage('failing-command', () => {
            executions += 1;
            throw new Error('command failed');
        });
        sxServer.onMessage('next-command', (data, socket, meta) => meta.seq);
        await client.connect('token');

        await assert.rejects(() => client.send('failing-command', {}), /command failed/);
        assert.strictEqual(executions, 1);
        assert.strictEqual(await client.send('next-command', {}), 2);
        assert.strictEqual(client.reliableOutbox.size, 0);

        await sxServer.db.del('sxReliableClients', JSON.stringify(['test-principal', clientId]));
        await cleanup(httpServer, client);
    });

    it('continues the client sequence after restarting the server', async function () {
        const firstServer = await createTestServer({}, { reliable });
        const clientId = 'client-server-restart';
        const client = createReliableClient(firstServer.port, clientId);
        const sequences = [];

        firstServer.sxServer.onMessage('client-restart', (data, socket, meta) => {
            sequences.push(meta.seq);
        });
        await client.connect('token');
        await client.send('client-restart', { number: 1 });
        await new Promise((resolve) => firstServer.sxServer.io.close(resolve));
        await waitFor(() => !client.isConnected);

        const secondHttpServer = createServer();
        const secondSxServer = new SxServer(secondHttpServer, {}, {
            debug: 'none',
            path: resolvePath(import.meta.dirname, '..', 'db'),
            reliable
        });
        secondSxServer.onMessage('client-restart', (data, socket, meta) => {
            sequences.push(meta.seq);
        });
        await new Promise((resolve) => secondHttpServer.listen(firstServer.port, resolve));

        await client.connect('token');
        await client.send('client-restart', { number: 2 });
        assert.deepStrictEqual(sequences, [1, 2]);

        await secondSxServer.db.del('sxReliableClients', JSON.stringify(['test-principal', clientId]));
        await cleanup(secondHttpServer, client);
    });

    it('continues the server sequence after recreating a client with the same ID', async function () {
        const { httpServer, sxServer, port } = await createTestServer({}, { reliable });
        const clientId = 'recreated-client';
        const sequences = [];
        let client = createReliableClient(port, clientId);

        sxServer.onMessage('recreated-client-message', (data, socket, meta) => {
            sequences.push(meta.seq);
        });
        await client.connect('token');
        await client.send('recreated-client-message', { number: 1 });
        client.disconnect();
        await waitFor(() => sxServer.io.sockets.sockets.size === 0);

        client = createReliableClient(port, clientId);
        await client.connect('token');
        await client.send('recreated-client-message', { number: 2 });
        assert.deepStrictEqual(sequences, [1, 2]);

        await sxServer.db.del('sxReliableClients', JSON.stringify(['test-principal', clientId]));
        await cleanup(httpServer, client);
    });

    it('scopes identical client IDs by authenticated identity', async function () {
        const scopedReliable = { ...reliable, identity: (auth) => auth.userId };
        const { httpServer, sxServer, port } = await createTestServer({}, { reliable: scopedReliable });
        sxServer.setAuthHandler((token) => ({ userId: token }));
        const firstClient = createReliableClient(port, 'shared-device');
        const secondClient = createReliableClient(port, 'shared-device');
        const seen = [];

        sxServer.onMessage('scoped', ({ owner }, socket, meta) => {
            seen.push({ owner, userId: socket.auth.userId, seq: meta.seq });
        });
        await firstClient.connect('first-user');
        await secondClient.connect('second-user');
        await firstClient.send('scoped', { owner: 'first' });
        await secondClient.send('scoped', { owner: 'second' });

        assert.deepStrictEqual(seen, [
            { owner: 'first', userId: 'first-user', seq: 1 },
            { owner: 'second', userId: 'second-user', seq: 1 }
        ]);

        await sxServer.db.del('sxReliableClients', JSON.stringify(['first-user', 'shared-device']));
        await sxServer.db.del('sxReliableClients', JSON.stringify(['second-user', 'shared-device']));
        firstClient.disconnect();
        secondClient.disconnect();
        await cleanup(httpServer);
    });

    it('uses reliable defaults and validates explicit overrides', async function () {
        const { httpServer, sxServer } = await createTestServer({}, {
            reliable: { enabled: true }
        });
        const invalidHttpServer = createServer();

        assert.deepStrictEqual(sxServer.reliable, {
            enabled: true,
            retentionMs: 24 * 60 * 60 * 1000,
            maxMessagesPerRoom: 10_000,
            identity: null,
            storage: 'memory'
        });
        assert.throws(
            () => new SxServer(invalidHttpServer, {}, {
                path: resolvePath(import.meta.dirname, '..', 'db'),
                reliable: { enabled: 'yes' }
            }),
            /reliable\.enabled/
        );
        assert.throws(
            () => new SxServer(invalidHttpServer, {}, {
                path: resolvePath(import.meta.dirname, '..', 'db'),
                reliable: { enabled: true, retentionMs: 0 }
            }),
            /reliable\.retentionMs/
        );
        assert.throws(
            () => new SxServer(invalidHttpServer, {}, {
                path: resolvePath(import.meta.dirname, '..', 'db'),
                reliable: {
                    enabled: true,
                    maxMessagesPerRoom: 0
                }
            }),
            /reliable\.maxMessagesPerRoom/
        );
        assert.throws(
            () => new SxServer(invalidHttpServer, {}, {
                path: resolvePath(import.meta.dirname, '..', 'db'),
                reliable: { enabled: true, identity: 'user-id' }
            }),
            /reliable\.identity/
        );
        await cleanup(httpServer);
    });

    it('does not add a public send method when the feature is disabled', async function () {
        const { httpServer, sxServer } = await createTestServer({}, {
            reliable: { enabled: false }
        });
        const sender = sxServer.to('disabled-room');

        assert.strictEqual(sender.sendReliable, undefined);
        assert.strictEqual(typeof sender.send, 'function');
        await cleanup(httpServer);
    });

    it('generates a client ID unless an explicit one is configured', async function () {
        assert.throws(
            () => createTestClient(1, {}, { reliable: { enabled: 'yes' } }),
            /reliable\.enabled/
        );
        assert.throws(
            () => createTestClient(1, {}, { reliable: { id: '' } }),
            /reliable\.id/
        );
        const disabledClient = createTestClient(1);
        const generatedClient = createReliableClient(1);
        const otherGeneratedClient = createReliableClient(1);
        const explicitClient = createReliableClient(1, 'explicit-client');

        const generatedId = await generatedClient.reliableIdPromise;
        const otherGeneratedId = await otherGeneratedClient.reliableIdPromise;
        assert.strictEqual(disabledClient.reliable.enabled, false);
        assert.strictEqual(generatedClient.reliable.enabled, true);
        assert.strictEqual(typeof generatedId, 'string');
        assert.notStrictEqual(generatedId, otherGeneratedId);
        assert.strictEqual(await explicitClient.reliableIdPromise, 'explicit-client');
    });

    it('waits for client reliable negotiation before resolving connect', async function () {
        const { httpServer, port } = await createTestServer();
        const client = createReliableClient(port, 'slow-negotiation-client');
        const adoptServerSequence = client._adoptReliableServerSequence.bind(client);
        let releaseNegotiation;
        const negotiationBlocked = new Promise((resolve) => {
            releaseNegotiation = resolve;
        });
        let connected = false;

        client._adoptReliableServerSequence = async (...args) => {
            await negotiationBlocked;
            await adoptServerSequence(...args);
        };
        const connection = client.connect('token').then(() => {
            connected = true;
        });
        await waitFor(() => client.reliableReadyPromise !== null);
        assert.strictEqual(connected, false);

        releaseNegotiation();
        await connection;
        assert.strictEqual(connected, true);
        await cleanup(httpServer, client);
    });

    it('serializes initial replay with live sends', async function () {
        const { httpServer, sxServer, port } = await createTestServer({}, { reliable });
        const room = `reliable-join-race-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const received = [];
        const client = createReliableClient(port, 'join-race-client');

        await sxServer.to(room).send('numbered', { number: 1 });
        await sxServer.to(room).send('numbered', { number: 2 });
        await client.connect('token');
        client.onMessage('numbered', ({ number }) => received.push(number));

        const serverSocket = [...sxServer.io.sockets.sockets.values()][0];
        const originalJoin = serverSocket.join.bind(serverSocket);
        let releaseJoin;
        const joinBlocked = new Promise((resolve) => {
            releaseJoin = resolve;
        });
        let joined;
        const socketJoined = new Promise((resolve) => {
            joined = resolve;
        });
        serverSocket.join = async (joinedRoom) => {
            await originalJoin(joinedRoom);
            joined();
            await joinBlocked;
        };

        const clientJoin = client.join(room);
        await socketJoined;
        const liveSend = sxServer.to(room).send('numbered', { number: 3 });
        releaseJoin();
        await Promise.all([clientJoin, liveSend]);

        await waitFor(() => received.length === 3);
        assert.deepStrictEqual(received, [1, 2, 3]);

        await sxServer.db.del('sxReliableRooms', room);
        await cleanup(httpServer, client);
    });

    it('replaces a persisted cursor when afterSeq is explicit', async function () {
        const client = createReliableClient(1, 'cursor-reset-client');
        const key = client._reliableCursorKey('cursor-reset-room', 'cursor-reset-client');
        let record = { key, seq: 10 };
        const createRequest = (result, update) => {
            const request = { result };
            queueMicrotask(() => {
                if (update) update();
                request.onsuccess();
            });
            return request;
        };
        const store = {
            get: () => createRequest(record),
            put: (nextRecord) => createRequest(undefined, () => {
                record = nextRecord;
            })
        };
        client.useIndexedDB = true;
        client.dbReady = Promise.resolve();
        client.db = {
            transaction: () => ({
                objectStore: () => store
            })
        };

        await client._saveReliableCursor('cursor-reset-room', 4, { replace: true });
        assert.strictEqual(record.seq, 4);
        await client._saveReliableCursor('cursor-reset-room', 3);
        assert.strictEqual(record.seq, 4);
    });

    it('detects a gap, replays from the missing sequence, and deduplicates the replay', async function () {
        const { httpServer, sxServer, port } = await createTestServer({}, { reliable });
        const room = `reliable-gap-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const received = [];
        const metadata = [];
        const client = createReliableClient(port);

        await client.connect('token');
        client.onMessage('numbered', ({ number }, socket, meta) => {
            received.push(number);
            metadata.push(meta);
        });
        await client.join(room);

        const first = await sxServer.to(room).send('numbered', { number: 1 });
        assert.strictEqual(first.seq, 1);
        assert.strictEqual(typeof first.id, 'string');
        await waitFor(() => received.length === 1);

        const serverSocket = [...sxServer.io.sockets.sockets.values()][0];
        await serverSocket.leave(room);
        await sxServer.to(room).send('numbered', { number: 2 });
        await serverSocket.join(room);
        await sxServer.to(room).send('numbered', { number: 3 });

        await waitFor(() => received.length === 3);
        assert.deepStrictEqual(received, [1, 2, 3]);
        assert.deepStrictEqual(metadata.map(({ seq }) => seq), [1, 2, 3]);
        assert.strictEqual(new Set(metadata.map(({ id }) => id)).size, 3);

        await sxServer.db.del('sxReliableRooms', room);
        await cleanup(httpServer, client);
    });

    it('serializes asynchronous handlers within each room', async function () {
        const { httpServer, sxServer, port } = await createTestServer({}, { reliable });
        const room = `reliable-order-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const steps = [];
        const client = createReliableClient(port, 'order-client');

        await client.connect('token');
        client.onMessage('ordered', async ({ number }) => {
            steps.push(`start-${number}`);
            if (number === 1) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
            steps.push(`end-${number}`);
        });
        await client.join(room);

        await Promise.all([
            sxServer.to(room).send('ordered', { number: 1 }),
            sxServer.to(room).send('ordered', { number: 2 })
        ]);

        await waitFor(() => steps.length === 4);
        assert.deepStrictEqual(steps, ['start-1', 'end-1', 'start-2', 'end-2']);

        await sxServer.db.del('sxReliableRooms', room);
        await cleanup(httpServer, client);
    });

    it('tracks broadcast-room cursors independently for each client', async function () {
        const { httpServer, sxServer, port } = await createTestServer({}, { reliable });
        const room = `reliable-broadcast-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const firstReceived = [];
        const secondReceived = [];
        const firstClient = createReliableClient(port, 'first-client');
        const secondClient = createReliableClient(port, 'second-client');

        await firstClient.connect('first-token');
        await secondClient.connect('second-token');
        firstClient.onMessage('broadcast', ({ number }) => firstReceived.push(number));
        secondClient.onMessage('broadcast', ({ number }) => secondReceived.push(number));
        await firstClient.join(room);
        await secondClient.join(room);

        await sxServer.to(room).send('broadcast', { number: 1 });
        const firstServerSocket = [...sxServer.io.sockets.sockets.values()]
            .find((socket) => socket.handshake.auth.token === 'first-token');
        await firstServerSocket.leave(room);
        await sxServer.to(room).send('broadcast', { number: 2 });
        await firstServerSocket.join(room);
        await sxServer.to(room).send('broadcast', { number: 3 });

        await waitFor(() => firstReceived.length === 3 && secondReceived.length === 3);
        assert.deepStrictEqual(firstReceived, [1, 2, 3]);
        assert.deepStrictEqual(secondReceived, [1, 2, 3]);

        firstClient.disconnect();
        secondClient.disconnect();
        await sxServer.db.del('sxReliableRooms', room);
        await cleanup(httpServer);
    });

    it('continues the durable sequence after recreating the server', async function () {
        const room = `reliable-restart-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const firstServer = await createTestServer({}, { reliable });

        await firstServer.sxServer.to(room).send('restart', { number: 1 });
        await firstServer.sxServer.to(room).send('restart', { number: 2 });
        await cleanup(firstServer.httpServer);

        const secondServer = await createTestServer({}, { reliable });
        const received = [];
        const client = createReliableClient(secondServer.port, 'restart-client');
        await client.connect('token');
        client.onMessage('restart', ({ number }) => received.push(number));
        await client.join(room, { afterSeq: 0 });

        await waitFor(() => received.length === 2);
        const next = await secondServer.sxServer.to(room).send('restart', { number: 3 });
        await waitFor(() => received.length === 3);

        assert.strictEqual(next.seq, 3);
        assert.deepStrictEqual(received, [1, 2, 3]);

        await secondServer.sxServer.db.del('sxReliableRooms', room);
        await cleanup(secondServer.httpServer, client);
    });

    it('resumes from the retained log when a saved cursor is older than it', async function () {
        const { httpServer, sxServer, port } = await createTestServer({}, {
            reliable: { ...reliable, maxMessagesPerRoom: 2 }
        });
        const room = `reliable-expired-${Date.now()}-${Math.random().toString(16).slice(2)}`;

        await sxServer.to(room).send('event', { number: 1 });
        await sxServer.to(room).send('event', { number: 2 });
        await sxServer.to(room).send('event', { number: 3 });

        const client = createReliableClient(port, 'expired-client');
        const received = [];
        const notifications = [];
        await client.connect('token');
        client.onMessage('event', ({ number }) => received.push(number));
        client.onMessage('sx_resync_required', (details) => notifications.push(details));
        await client.join(room, { afterSeq: 0 });
        await waitFor(() => received.length === 2);
        assert.deepStrictEqual(received, [2, 3]);
        assert.strictEqual(notifications.length, 1);
        assert.strictEqual(notifications[0].reason, 'cursor_expired');
        const serverSocket = [...sxServer.io.sockets.sockets.values()][0];
        assert.strictEqual(serverSocket.rooms.has(room), true);

        await sxServer.db.del('sxReliableRooms', room);
        await cleanup(httpServer, client);
    });

    it('resumes an expired room on automatic reconnect along with the other rooms', async function () {
        const { httpServer, sxServer, port } = await createTestServer({}, {
            reliable: { ...reliable, maxMessagesPerRoom: 2 }
        });
        const room = `expired-reconnect-${Date.now()}`;
        const otherRoom = `${room}-other`;
        const client = createTestClient(port, {
            reconnection: true,
            reconnectionDelay: 10,
            reconnectionDelayMax: 10,
            randomizationFactor: 0
        });
        const received = [];
        const notifications = [];
        let releaseAuth;
        let reconnecting;
        const reconnectStarted = new Promise((resolve) => { reconnecting = resolve; });
        const authBlocked = new Promise((resolve) => { releaseAuth = resolve; });

        try {
            await client.connect('token');
            client.onMessage('event', (data) => received.push(data));
            client.onMessage('sx_resync_required', (details) => notifications.push(details));
            await client.join(room);
            await client.join(otherRoom);
            await sxServer.to(room).send('event', 1);
            await waitFor(() => received.length === 1);

            sxServer.setAuthHandler(async () => {
                reconnecting();
                await authBlocked;
                return {};
            });
            [...sxServer.io.sockets.sockets.values()][0].conn.close();
            await reconnectStarted;
            for (const number of [2, 3, 4]) await sxServer.to(room).send('event', number);
            await sxServer.to(otherRoom).send('event', 'recovered');
            releaseAuth();

            await waitFor(() => notifications.length === 1 && received.length === 4);
            assert.strictEqual(notifications[0].room, room);
            assert.strictEqual(notifications[0].reason, 'cursor_expired');
            assert.strictEqual(client.joinedRooms.has(room), true);
            assert.strictEqual(client.joinedRooms.has(otherRoom), true);
            const socket = [...sxServer.io.sockets.sockets.values()][0];
            assert.strictEqual(socket.rooms.has(room), true);
            assert.strictEqual(socket.rooms.has(otherRoom), true);
            assert.deepStrictEqual(received.filter((value) => typeof value === 'number'), [1, 3, 4]);
            assert.ok(received.includes('recovered'));
        } finally {
            releaseAuth();
            await sxServer.db.del('sxReliableRooms', room);
            await sxServer.db.del('sxReliableRooms', otherRoom);
            await cleanup(httpServer, client);
        }
    });

    it('resumes a live stream from the retained log when a detected gap expired', async function () {
        const { httpServer, sxServer, port } = await createTestServer({}, {
            reliable: { ...reliable, maxMessagesPerRoom: 2 }
        });
        const room = `reliable-live-expired-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const client = createReliableClient(port, 'live-expired-client');
        const received = [];
        let resync;

        await client.connect('token');
        client.onMessage('event', ({ number }) => received.push(number));
        client.onMessage('sx_resync_required', (details) => {
            resync = details;
        });
        await client.join(room);
        await sxServer.to(room).send('event', { number: 1 });
        await waitFor(() => received.length === 1);

        const serverSocket = [...sxServer.io.sockets.sockets.values()][0];
        await serverSocket.leave(room);
        await sxServer.to(room).send('event', { number: 2 });
        await sxServer.to(room).send('event', { number: 3 });
        await sxServer.to(room).send('event', { number: 4 });
        await serverSocket.join(room);
        await sxServer.to(room).send('event', { number: 5 });

        await waitFor(() => resync !== undefined && received.length === 3);
        assert.deepStrictEqual(received, [1, 4, 5]);
        assert.strictEqual(resync.reason, 'cursor_expired');
        assert.strictEqual(serverSocket.rooms.has(room), true);
        assert.strictEqual(client.joinedRooms.has(room), true);

        await sxServer.db.del('sxReliableRooms', room);
        await cleanup(httpServer, client);
    });
});

describe('Disconnect', function () {
    let httpServer, sxServer, port;

    before(async function () {
        ({ httpServer, sxServer, port } = await createTestServer());
    });

    after(async function () {
        await cleanup(httpServer);
    });

    it('should set isConnected to false after disconnect', async function () {
        const client = createTestClient(port);
        await client.connect('token');
        assert.strictEqual(client.isConnected, true);

        client.disconnect();
        assert.strictEqual(client.isConnected, false);
        assert.strictEqual(client.socket, null);
    });

    it('should handle disconnect when not connected', function () {
        const client = createTestClient(port);
        // Should not throw
        client.disconnect();
        assert.strictEqual(client.isConnected, false);
    });
});
