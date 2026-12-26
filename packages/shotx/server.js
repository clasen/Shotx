import { Server } from 'socket.io';
import LemonLog from 'lemonlog';
import { isAbsolute, join } from 'node:path';
import { v7 as uuidv7 } from 'uuid';
import { LogStore, MemoryStore } from './store.js';

const logFileName = 'shotx.jsonl';
const defaultReliableRetentionMs = 24 * 60 * 60 * 1000;
const defaultReliableMaxMessages = 10_000;
const defaultReliableStorage = 'disk';
const reliableStorages = ['memory', 'disk'];

function snapshotReliableValue(value) {
    return JSON.parse(JSON.stringify(value));
}

function pruneHistory(entries, now, { retentionMs, maxMessagesPerRoom }) {
    const cutoff = now - retentionMs;
    let drop = Math.max(0, entries.length - maxMessagesPerRoom);
    while (drop < entries.length && entries[drop].storedAt < cutoff) drop++;
    if (drop > 0) entries.splice(0, drop);
}

function validateReliableConfig(reliable) {
    if (reliable === undefined) {
        return {
            enabled: false,
            retentionMs: defaultReliableRetentionMs,
            maxMessagesPerRoom: defaultReliableMaxMessages,
            identity: null,
            storage: defaultReliableStorage
        };
    }
    if (!reliable || typeof reliable !== 'object') {
        throw new Error('reliable must be an object');
    }
    if (reliable.enabled !== undefined && typeof reliable.enabled !== 'boolean') {
        throw new Error('reliable.enabled must be a boolean');
    }
    if (reliable.retentionMs !== undefined
        && (!Number.isSafeInteger(reliable.retentionMs) || reliable.retentionMs <= 0)) {
        throw new Error('reliable.retentionMs must be a positive integer');
    }
    if (reliable.maxMessagesPerRoom !== undefined
        && (!Number.isSafeInteger(reliable.maxMessagesPerRoom) || reliable.maxMessagesPerRoom <= 0)) {
        throw new Error('reliable.maxMessagesPerRoom must be a positive integer');
    }
    if (reliable.identity !== undefined && typeof reliable.identity !== 'function') {
        throw new Error('reliable.identity must be a function');
    }
    if (reliable.storage !== undefined && !reliableStorages.includes(reliable.storage)) {
        throw new Error(`reliable.storage must be one of: ${reliableStorages.join(', ')}`);
    }

    return {
        enabled: reliable.enabled ?? false,
        retentionMs: reliable.retentionMs ?? defaultReliableRetentionMs,
        maxMessagesPerRoom: reliable.maxMessagesPerRoom ?? defaultReliableMaxMessages,
        identity: reliable.identity ?? null,
        storage: reliable.storage ?? defaultReliableStorage
    };
}

export default class SxServer {

    constructor(server, opts = {}, { auto404 = true, debug = 'none', reliable, path } = {}) {
        if (!server) {
            throw new Error('HTTP(s) server must be provided');
        }
        if (typeof path !== 'string' || path.trim() === '' || !isAbsolute(path)) {
            throw new Error('path must be an absolute directory path');
        }

        this.log = new LemonLog("SxServer", debug);
        this.reliable = validateReliableConfig(reliable);

        const defaultOptions = {
            path: '/shotx/',
            cors: {
                origin: '*',
                methods: ['GET', 'POST']
            },
            maxHttpBufferSize: (2 * 1024 * 1024)
        }
        opts = { ...defaultOptions, ...opts };
        // Socket.IO wraps the existing request listeners, so they must be counted before it attaches.
        const hasRequestHandler = server.listenerCount('request') > 0;
        this.io = new Server(server, opts);

        if (auto404 && !hasRequestHandler) {
            server.on('request', (req, res) => {
                if (req.url && req.url.startsWith(opts.path)) return;
                if (server.listenerCount('request') > ownListenerCount) return;
                res.writeHead(404);
                res.end();
            });
            const ownListenerCount = server.listenerCount('request');
        }

        this.messageHandlers = new Map();
        this.authHandler = this.defaultAuthHandler;
        const prune = (entries) => pruneHistory(entries, Date.now(), this.reliable);
        this.store = new LogStore(join(path, logFileName), { prune, log: this.log });
        this.reliableStore = this.reliable.storage === 'disk' ? this.store : new MemoryStore({ prune });
        this.roomOperations = new Map();
        this.roomBatches = new Map();
        this.clientOperations = new Map();
        this.unsavedClientResponses = new Map();

        // Configurar middleware de autenticación
        this.io.use(async (socket, next) => {
            try {
                const token = socket.handshake?.auth?.token;
                if (!token) {
                    this.log.warn(`<-- [${socket.id}] (AUTH_NULL) Authentication failed: No token provided`);
                    return next(new Error('AUTH_NULL'));
                }
                const auth = await this.authHandler(token, socket);
                if (auth) {
                    socket.auth = auth;
                    const reliableEnabled = socket.handshake?.auth?.reliableEnabled ?? false;
                    if (typeof reliableEnabled !== 'boolean') {
                        return next(new Error('RELIABLE_CONFIG_INVALID'));
                    }
                    socket.reliableClientEnabled = reliableEnabled;
                    if (reliableEnabled) {
                        const clientId = socket.handshake?.auth?.reliableId;
                        if (typeof clientId !== 'string' || clientId.length === 0) {
                            return next(new Error('RELIABLE_ID_REQUIRED'));
                        }
                        let principalId = null;
                        if (this.reliable.identity) {
                            principalId = await this.reliable.identity(auth, socket);
                            if (typeof principalId !== 'string' || principalId.length === 0) {
                                return next(new Error('RELIABLE_IDENTITY_REQUIRED'));
                            }
                        }
                        socket.reliableClientId = clientId;
                        socket.reliableClientKey = JSON.stringify([principalId, clientId]);
                    }
                    next();
                } else {
                    this.log.warn(`<-- [${socket.id}] (AUTH_FAIL) Authentication failed: Invalid credentials`);
                    return next(new Error('AUTH_FAIL'));
                }
            } catch (error) {
                this.log.error(`<-- [${socket.id}] (AUTH_ERROR) Authentication error`, error);
                next(new Error('AUTH_ERROR'));
            }
        });

        this.setupListeners();
    }

    setAuthHandler(handler) {
        if (typeof handler !== 'function') {
            throw new Error('Authentication handler must be a function');
        }
        this.authHandler = handler;
        return this;
    }

    defaultAuthHandler(token, socket) {
        return {};
    }

    onMessage(route, handler) {
        if (typeof route !== 'string' || typeof handler !== 'function') {
            throw new Error('Invalid parameters for onMessage');
        }
        this.messageHandlers.set(route, handler);
        return this;
    }

    setupListeners() {
        this.io.on('connection', async (socket) => {
            this.log.info(`<-- [${socket.id}] Client connected`);

            // Listener for messages with type-based routing
            socket.on('message', async (message, callback) => {
                await this.handleMessage(socket, message, callback);
            });

            // Listener for disconnection
            socket.on('disconnect', () => {
                this.log.info(`<-- [${socket.id}] Client disconnected`);
            });

            // Listener for errors
            socket.on('error', (error) => {
                this.log.error(`<-- [${socket.id}] Error:`, error);
            });

            try {
                if (socket.reliableClientEnabled || this.reliable.enabled) {
                    await this.reliableStore.load();
                    const nextSeq = socket.reliableClientEnabled
                        ? await this.getReliableClientNextSeq(socket.reliableClientKey)
                        : undefined;
                    socket.emit('sx_reliable_ready', { epoch: this.reliableStore.epoch, nextSeq });
                }
                socket.emit('auth_success', socket.auth);
            } catch (error) {
                this.log.error(`<-- [${socket.id}] Reliable initialization failed:`, error);
                socket.disconnect(true);
            }
        });

        // Listener for join room
        this.onMessage('sx_join', async (data, socket) => {
            if (this.reliable.enabled) {
                const replay = await this.replayReliableMessages(data.room, socket, {
                    startSeq: Number.isSafeInteger(data.afterSeq) ? data.afterSeq + 1 : null,
                    hasCursor: Number.isSafeInteger(data.afterSeq),
                    epoch: data.epoch ?? null,
                    joinSocket: true
                });
                if (replay.status === 'resync_required') {
                    return { reliable: replay };
                }
                this.log.info(`<-- [${socket.id}] Joined reliable room: ${data.room}`);
                return { reliable: replay };
            }

            await socket.join(data.room);
            this.log.info(`<-- [${socket.id}] Joined room: ${data.room}`);
            await this.processRoomMessages(data.room);
        });

        // Listener for leave room
        this.onMessage('sx_leave', async (data, socket) => {
            await socket.leave(data.room);
            this.log.info(`<-- [${socket.id}] Left room: ${data.room}`);
        });

        this.onMessage('sx_replay', async (data, socket) => {
            if (!this.reliable.enabled) {
                throw new Error('Reliable room delivery is not configured');
            }
            if (!data || typeof data.room !== 'string' || !Number.isSafeInteger(data.fromSeq) || data.fromSeq < 1) {
                throw new Error('Invalid reliable replay request');
            }
            if (!socket.rooms.has(data.room)) {
                throw new Error(`Socket is not joined to room: ${data.room}`);
            }

            return this.replayReliableMessages(data.room, socket, {
                startSeq: data.fromSeq,
                hasCursor: true,
                epoch: data.epoch ?? null
            });
        });
    }

    async handleMessage(socket, message, callback) {
        const respond = typeof callback === 'function' ? callback : () => {};
        try {
            // Validate that message is an object
            if (!message || typeof message !== 'object') {
                return respond({ meta: { success: false, code: 2001, error: 'Invalid message format' }, data: null });
            }

            const { meta, data } = message;

            // Validate that meta exists and has a valid message type
            if (!meta || typeof meta.type !== 'string') {
                return respond({ meta: { success: false, code: 2002, error: 'Invalid message type' }, data: null });
            }

            this.log.info(`<-- [${socket.id}] - ${meta.type}`, message);

            if (socket.reliableClientEnabled && (meta.seq !== undefined || meta.stream !== undefined)) {
                return respond(await this.handleReliableClientMessage(socket, message));
            }

            respond(await this.executeMessageHandler(socket, meta, data));
        } catch (error) {
            this.log.error(`<-- [${socket.id}] Error al procesar el mensaje:`, error);
            respond({ meta: { success: false, code: 2004, error: error.message || 'Error processing message' }, data: null });
        }
    }

    async executeMessageHandler(socket, meta, data) {
        const handler = this.messageHandlers.get(meta.type);
        if (!handler) {
            return { meta: { success: false, code: 2003, error: `Unknown message type: ${meta.type}` }, data: null };
        }

        try {
            const result = await handler(data, socket, meta);
            return { meta: { success: true }, data: result };
        } catch (error) {
            this.log.error(`<-- [${socket.id}] Error al procesar el mensaje:`, error);
            return { meta: { success: false, code: 2004, error: error.message || 'Error processing message' }, data: null };
        }
    }

    to(room) {
        const roomSender = {
            send: (type, data) => {
                if (this.reliable.enabled) {
                    return this._sendReliableRoomMessage(room, type, data);
                }

                const message = {
                    meta: { type },
                    data
                };

                // Check if room has connected clients
                const roomSockets = this.io.sockets.adapter.rooms.get(room);

                if (roomSockets && roomSockets.size > 0) {
                    // Room has connected clients, send message immediately
                    this.log.info(`--> [room:${room}] Sending message: ${type}`, message);
                    this.io.to(room).emit('message', message);
                } else {
                    // Room is offline, persist the message
                    this.log.info(`--> [room:${room}] Room offline, persisting message: ${type}`, message);
                    const persistence = this._persistRoomMessage(room, type, data);
                    // Callers may ignore the promise, so a failure must not become an unhandled rejection.
                    persistence.catch((error) => {
                        this.log.error(`--> [room:${room}] Failed to persist message: ${type}`, error);
                    });
                    return persistence;
                }
            },
        };

        return roomSender;
    }

    async _persistRoomMessage(room, type, data) {
        const message = snapshotReliableValue({ type, data });
        await this.runRoomOperation(room, () => this.store.appendOffline(String(room), message));
    }

    async _sendReliableRoomMessage(room, type, data) {
        if (typeof room !== 'string' || typeof type !== 'string') {
            throw new Error('Reliable room and message type must be strings');
        }

        const disk = this.reliable.storage === 'disk';
        const message = { meta: { type, id: uuidv7(), stream: room }, data };
        const stored = disk ? snapshotReliableValue({ data }) : null;
        let batch = this.roomBatches.get(room);
        if (!batch || batch.entries.length >= this.reliable.maxMessagesPerRoom) {
            batch = { entries: [] };
            batch.operation = this.runRoomOperation(room, async () => {
                if (this.roomBatches.get(room) === batch) this.roomBatches.delete(room);
                let { nextSeq } = await this.reliableStore.read('rooms', room);
                const storedAt = Date.now();
                const entries = batch.entries.map(({ message: { meta, data }, stored }) => {
                    meta.seq = nextSeq++;
                    return { seq: meta.seq, id: meta.id, type: meta.type, ...(stored ?? snapshotReliableValue({ data })), storedAt };
                });
                await this.reliableStore.append('rooms', room, entries);

                for (const { message } of batch.entries) {
                    this.io.to(room).emit('message', message);
                    this.log.info(`--> [room:${room}] Sent reliable message: ${message.meta.type}`, message);
                }
            });
            if (disk) this.roomBatches.set(room, batch);
        }
        batch.entries.push({ message, stored });
        await batch.operation;
        return { id: message.meta.id, seq: message.meta.seq };
    }

    runRoomOperation(room, operation) {
        // A replay must observe only publications queued before it.
        this.roomBatches.delete(room);
        const previous = this.roomOperations.get(room) || Promise.resolve();
        const current = previous.catch(() => {}).then(operation);
        this.roomOperations.set(room, current);

        const cleanup = () => {
            if (this.roomOperations.get(room) === current) {
                this.roomOperations.delete(room);
            }
        };
        current.then(cleanup, cleanup);
        return current;
    }

    toReliableEnvelope(room, { type, id, seq, data }) {
        return { meta: { type, id, stream: room, seq }, data };
    }

    replayReliableMessages(room, socket, { startSeq, hasCursor, joinSocket = false, epoch }) {
        return this.runRoomOperation(room, async () => {
            const { nextSeq, entries } = await this.reliableStore.read('rooms', room);
            pruneHistory(entries, Date.now(), this.reliable);

            const latestSeq = nextSeq - 1;
            const earliestSeq = nextSeq - entries.length;
            const requestedSeq = startSeq ?? earliestSeq;

            if (hasCursor && epoch !== this.reliableStore.epoch) {
                return {
                    status: 'resync_required',
                    reason: 'server_restarted',
                    earliestSeq,
                    latestSeq
                };
            }
            if (hasCursor && requestedSeq < earliestSeq && requestedSeq <= latestSeq) {
                return {
                    status: 'resync_required',
                    reason: 'cursor_expired',
                    earliestSeq,
                    latestSeq
                };
            }
            if (hasCursor && requestedSeq > latestSeq + 1) {
                return {
                    status: 'resync_required',
                    reason: 'cursor_ahead',
                    earliestSeq,
                    latestSeq
                };
            }

            if (joinSocket) {
                await socket.join(room);
            }

            let replayed = 0;
            for (const entry of entries) {
                if (entry.seq < requestedSeq) continue;
                socket.emit('message', this.toReliableEnvelope(room, entry));
                replayed += 1;
            }

            return { status: 'ok', replayed, earliestSeq, latestSeq };
        });
    }

    runClientOperation(clientKey, operation) {
        const previous = this.clientOperations.get(clientKey) || Promise.resolve();
        const current = previous.catch(() => {}).then(operation);
        this.clientOperations.set(clientKey, current);

        const cleanup = () => {
            if (this.clientOperations.get(clientKey) === current) {
                this.clientOperations.delete(clientKey);
            }
        };
        current.then(cleanup, cleanup);
        return current;
    }

    getReliableClientNextSeq(clientKey) {
        return this.runClientOperation(clientKey, async () => (
            (await this.reliableStore.read('clients', clientKey)).nextSeq
        ));
    }

    handleReliableClientMessage(socket, message) {
        const { meta, data } = message;
        if (typeof meta.id !== 'string'
            || meta.stream !== socket.reliableClientId
            || !Number.isSafeInteger(meta.seq)
            || meta.seq < 1) {
            return Promise.resolve({
                meta: { success: false, code: 'RELIABLE_INVALID_MESSAGE', error: 'Invalid reliable client message' },
                data: null
            });
        }

        return this.runClientOperation(socket.reliableClientKey, async () => {
            const { nextSeq, entries } = await this.reliableStore.read('clients', socket.reliableClientKey);
            const now = Date.now();

            const unsaved = this.unsavedClientResponses.get(socket.reliableClientKey);
            if (unsaved?.seq === meta.seq && unsaved.id === meta.id) {
                return this._saveReliableClientResponse(socket.reliableClientKey, unsaved, unsaved.response);
            }

            if (meta.seq < nextSeq) {
                pruneHistory(entries, now, this.reliable);
                const stored = entries[meta.seq - (nextSeq - entries.length)];
                if (!stored) {
                    return {
                        meta: {
                            success: false,
                            code: 'RELIABLE_RESYNC_REQUIRED',
                            error: 'Reliable response is no longer retained',
                            expectedSeq: nextSeq
                        },
                        data: null
                    };
                }
                if (stored.id !== meta.id) {
                    return {
                        meta: {
                            success: false,
                            code: 'RELIABLE_SEQUENCE_CONFLICT',
                            error: 'Reliable sequence already belongs to another message',
                            expectedSeq: nextSeq
                        },
                        data: null
                    };
                }
                return stored.response;
            }

            if (meta.seq > nextSeq) {
                return {
                    meta: {
                        success: false,
                        code: 'RELIABLE_REPLAY_REQUIRED',
                        error: 'Reliable client sequence has a gap',
                        expectedSeq: nextSeq
                    },
                    data: null
                };
            }

            const handled = await this.executeMessageHandler(socket, meta, data);
            const delivery = { reliable: true, seq: meta.seq, id: meta.id };
            let response = { meta: { ...handled.meta, ...delivery }, data: handled.data };
            let storedResponse;
            try {
                storedResponse = snapshotReliableValue(response);
            } catch (error) {
                this.log.error(`<-- [${socket.id}] Reliable response cannot be serialized: ${meta.type}`, error);
                response = { meta: { success: false, code: 2004, error: error.message, ...delivery }, data: null };
                storedResponse = response;
            }
            const entry = { seq: meta.seq, id: meta.id, response: storedResponse, storedAt: now };
            return this._saveReliableClientResponse(socket.reliableClientKey, entry, response);
        });
    }

    // The handler has already run. If its response cannot be saved, it is kept for the client's
    // retry so the handler does not run again.
    async _saveReliableClientResponse(clientKey, entry, response) {
        try {
            await this.reliableStore.append('clients', clientKey, [entry]);
        } catch (error) {
            this.log.error('Failed to save a reliable client response:', error);
            this.unsavedClientResponses.set(clientKey, entry);
            return {
                meta: { success: false, code: 'RELIABLE_SAVE_FAILED', error: 'Reliable response could not be saved' },
                data: null
            };
        }
        this.unsavedClientResponses.delete(clientKey);
        return response;
    }

    // Runs as a room operation so messages still being saved are delivered and none is cleared unsent.
    processRoomMessages(room) {
        return this.runRoomOperation(room, () => this._deliverOfflineMessages(room));
    }

    async _deliverOfflineMessages(room) {
        try {
            const pendingMessages = await this.store.readOffline(String(room));

            if (pendingMessages.length > 0) {
                this.log.info(`--> [room:${room}] Processing ${pendingMessages.length} pending messages`);

                for (const msg of pendingMessages) {
                    const message = {
                        meta: {
                            type: msg.type
                        },
                        data: msg.data
                    };

                    this.io.to(room).emit('message', message);
                    this.log.info(`--> [room:${room}] Sent pending message: ${msg.type}`, message);
                }

                // Clear processed messages
                await this.store.clearOffline(String(room));
            }
        } catch (error) {
            this.log.error(`Error processing room messages for ${room}:`, error);
        }
    }
}
