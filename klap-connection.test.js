'use strict';

const assert = require('assert');
const crypto = require('node:crypto');
const http = require('node:http');
const KlapConnection = require('./lib/tplink-smarthome-api/network/klap-connection').default;
const {Client} = require('./lib/tplink-smarthome-api');

const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
const md5 = data => crypto.createHash('md5').update(data).digest();
const authHash = (username, password) => md5(Buffer.concat([md5(Buffer.from(username)), md5(Buffer.from(password))]));
const log = {debug() {}, info() {}, warn() {}, error() {}};

/**
 * A fake Kasa plug speaking KLAP v1, written from the device's side: it derives the
 * session keys itself and checks the client's signature and sequence numbers.
 *
 * @param {{username: string, password: string}} login - the login the "device" accepts
 */
function fakePlug(login) {
    const plug = {handshakes: 0, requests: 0, rejectNext: false, relayState: 0, session: null};
    const auth = authHash(login.username, login.password);
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const body = Buffer.concat(chunks);
            const url = new URL(req.url, 'http://plug');
            const cookie = (req.headers.cookie || '').trim();

            if (url.pathname === '/app/handshake1') {
                const remoteSeed = crypto.randomBytes(16);
                plug.session = {localSeed: body, remoteSeed, id: crypto.randomBytes(8).toString('hex'), confirmed: false};
                res.writeHead(200, {'Set-Cookie': `TP_SESSIONID=${plug.session.id};TIMEOUT=86400`});
                return res.end(Buffer.concat([remoteSeed, sha256(body, auth)]));
            }
            const s = plug.session;
            if (!s || cookie !== `TP_SESSIONID=${s.id}`) {
                res.writeHead(403);
                return res.end();
            }
            if (url.pathname === '/app/handshake2') {
                const ok = body.equals(sha256(s.remoteSeed, auth));
                s.confirmed = ok;
                plug.handshakes += ok ? 1 : 0;
                res.writeHead(ok ? 200 : 403);
                return res.end();
            }
            if (url.pathname === '/app/request' && s.confirmed) {
                if (plug.rejectNext) {
                    plug.rejectNext = false;
                    plug.session = null;
                    res.writeHead(403);
                    return res.end();
                }
                const seeds = Buffer.concat([s.localSeed, s.remoteSeed, auth]);
                const key = sha256(Buffer.from('lsk'), seeds).subarray(0, 16);
                const ivBase = sha256(Buffer.from('iv'), seeds).subarray(0, 12);
                const sig = sha256(Buffer.from('ldk'), seeds).subarray(0, 28);
                const seq = Number(url.searchParams.get('seq'));
                const seqBuf = Buffer.alloc(4);
                seqBuf.writeInt32BE(seq, 0);
                const iv = Buffer.concat([ivBase, seqBuf]);
                const cipherText = body.subarray(32);
                assert.ok(body.subarray(0, 32).equals(sha256(sig, seqBuf, cipherText)), 'request signature');

                const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
                const request = JSON.parse(Buffer.concat([decipher.update(cipherText), decipher.final()]).toString());
                plug.requests++;
                let response;
                if (request.system && request.system.set_relay_state) {
                    plug.relayState = request.system.set_relay_state.state;
                    response = {system: {set_relay_state: {err_code: 0}}};
                } else {
                    response = {system: {get_sysinfo: {alias: 'Fake HS100', model: 'HS100(UK)', relay_state: plug.relayState, err_code: 0}}};
                }
                const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
                const out = Buffer.concat([cipher.update(JSON.stringify(response)), cipher.final()]);
                res.writeHead(200);
                return res.end(Buffer.concat([sha256(sig, seqBuf, out), out]));
            }
            res.writeHead(400);
            res.end();
        });
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
        plug.port = server.address().port;
        plug.close = () => new Promise(done => server.close(done));
        resolve(plug);
    }));
}

const SYSINFO = JSON.stringify({system: {get_sysinfo: {}}});

describe('KLAP connection', () => {
    let plug;
    let connection;

    afterEach(async () => {
        if (connection) {
            connection.close();
        }
        if (plug) {
            await plug.close();
        }
        connection = plug = undefined;
    });

    it('logs in with the Kasa setup login when no account is configured', async () => {
        plug = await fakePlug({username: 'kasa@tp-link.net', password: 'kasaSetup'});
        connection = new KlapConnection('127.0.0.1', log, () => undefined, plug.port);

        const info = JSON.parse(await connection.send(SYSINFO));

        assert.strictEqual(info.system.get_sysinfo.alias, 'Fake HS100');
    });

    it('logs in with the configured TP-Link account', async () => {
        plug = await fakePlug({username: 'me@example.com', password: 'secret'});
        connection = new KlapConnection('127.0.0.1', log, () => ({username: 'me@example.com', password: 'secret'}), plug.port);

        const info = JSON.parse(await connection.send(SYSINFO));

        assert.strictEqual(info.system.get_sysinfo.model, 'HS100(UK)');
    });

    it('says so when the device accepts none of the logins', async () => {
        plug = await fakePlug({username: 'me@example.com', password: 'secret'});
        connection = new KlapConnection('127.0.0.1', log, () => ({username: 'me@example.com', password: 'wrong'}), plug.port);

        await assert.rejects(connection.send(SYSINFO), /did not accept the TP-Link login/);
    });

    it('reuses the session across requests', async () => {
        plug = await fakePlug({username: 'kasa@tp-link.net', password: 'kasaSetup'});
        connection = new KlapConnection('127.0.0.1', log, () => undefined, plug.port);

        for (let i = 0; i < 3; i++) {
            await connection.send(SYSINFO);
        }

        assert.strictEqual(plug.handshakes, 1);
        assert.strictEqual(plug.requests, 3);
    });

    it('handshakes again when the device rejects the session', async () => {
        plug = await fakePlug({username: 'kasa@tp-link.net', password: 'kasaSetup'});
        connection = new KlapConnection('127.0.0.1', log, () => undefined, plug.port);
        await connection.send(SYSINFO);

        plug.rejectNext = true;
        const info = JSON.parse(await connection.send(SYSINFO));

        assert.strictEqual(info.system.get_sysinfo.err_code, 0);
        assert.strictEqual(plug.handshakes, 2);
    });

    it('sends concurrent requests one at a time, each with its own sequence number', async () => {
        plug = await fakePlug({username: 'kasa@tp-link.net', password: 'kasaSetup'});
        connection = new KlapConnection('127.0.0.1', log, () => undefined, plug.port);

        const results = await Promise.all([1, 0, 1, 0, 1].map(state =>
            connection.send(JSON.stringify({system: {set_relay_state: {state}}}))));

        assert.strictEqual(results.length, 5);
        assert.strictEqual(plug.relayState, 1);
        assert.strictEqual(plug.requests, 5);
    });
});

describe('Client with transport "klap"', () => {
    it('sends through the per-host KLAP connection and keeps it', async () => {
        const client = new Client({klapCredentials: {username: 'a', password: 'b'}});
        const sent = [];
        const connection = client.getKlapConnection('10.0.0.9');
        connection.send = async payload => {
            sent.push(payload);
            return JSON.stringify({system: {get_sysinfo: {alias: 'x', err_code: 0}}});
        };

        const info = await client.getSysInfo('10.0.0.9', undefined, {transport: 'klap'});

        assert.strictEqual(info.alias, 'x');
        assert.deepStrictEqual(sent, [SYSINFO]);
        assert.strictEqual(client.getKlapConnection('10.0.0.9'), connection);
        assert.deepStrictEqual(connection.getCredentials(), {username: 'a', password: 'b'});
        client.closeKlapConnections();
    });
});
