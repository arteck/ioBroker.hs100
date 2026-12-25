"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.KASA_DEFAULT_CREDENTIALS = void 0;
const crypto = require("node:crypto");
const http = require("node:http");
/**
 * Login candidates tried after the configured TP-Link account. Kasa devices that were
 * never bound to a cloud account accept the Kasa setup login, as python-kasa does.
 */
exports.KASA_DEFAULT_CREDENTIALS = [
    { username: 'kasa@tp-link.net', password: 'kasaSetup' },
    { username: '', password: '' },
];
const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
const md5 = (data) => crypto.createHash('md5').update(data).digest();
/**
 * KLAP v1 auth hash, used by Kasa (IOT) devices: md5(md5(username) + md5(password))
 */
function authHash({ username, password }) {
    return md5(Buffer.concat([
        md5(Buffer.from(username.normalize('NFKC'))),
        md5(Buffer.from(password.normalize('NFKC'))),
    ]));
}
/**
 * The session cipher derived from a completed handshake: AES-128-CBC whose IV ends in a
 * sequence number that increases with every request, plus a SHA-256 signature.
 */
class KlapCipher {
    constructor(localSeed, remoteSeed, hash) {
        const seeds = Buffer.concat([localSeed, remoteSeed, hash]);
        this.key = sha256(Buffer.from('lsk'), seeds).subarray(0, 16);
        const iv = sha256(Buffer.from('iv'), seeds);
        this.iv = iv.subarray(0, 12);
        this.seq = iv.subarray(-4).readInt32BE(0);
        this.sig = sha256(Buffer.from('ldk'), seeds).subarray(0, 28);
    }
    ivSeq(seq) {
        const seqBuf = Buffer.alloc(4);
        seqBuf.writeInt32BE(seq, 0);
        return Buffer.concat([this.iv, seqBuf]);
    }
    /**
     * @returns the signed request body and the sequence number it was encrypted with
     */
    encrypt(text) {
        this.seq = this.seq === 0x7fffffff ? -0x80000000 : this.seq + 1;
        const cipher = crypto.createCipheriv('aes-128-cbc', this.key, this.ivSeq(this.seq));
        const cipherText = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
        const seqBuf = Buffer.alloc(4);
        seqBuf.writeInt32BE(this.seq, 0);
        return { body: Buffer.concat([sha256(this.sig, seqBuf, cipherText), cipherText]), seq: this.seq };
    }
    decrypt(body, seq) {
        const decipher = crypto.createDecipheriv('aes-128-cbc', this.key, this.ivSeq(seq));
        return Buffer.concat([decipher.update(body.subarray(32)), decipher.final()]).toString('utf8');
    }
}
/**
 * Sends the Kasa JSON protocol over KLAP: the HTTP transport (port 80) that newer Kasa
 * firmware uses in place of the XOR protocol on port 9999. The payloads are unchanged.
 *
 * One connection per device keeps its session between requests, so polling doesn't
 * repeat the handshake. Requests are sent one at a time, because each response must be
 * decrypted with the sequence number of its own request.
 *
 * Ported from ioBroker.tapo (lib/utils/p100.ts, newTpLinkCipher.ts).
 * @hidden
 */
class KlapConnection {
    host;
    port;
    log;
    getCredentials;
    agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    session = null;
    queue = Promise.resolve();
    /**
     * @param getCredentials - returns the configured TP-Link account, or undefined
     */
    constructor(host, log, getCredentials, port = 80) {
        this.host = host;
        this.port = port;
        this.log = log;
        this.getCredentials = getCredentials;
    }
    get description() {
        return `KLAP ${this.host}:${this.port}`;
    }
    /**
     * @param payload - Kasa JSON request
     * @returns the device's JSON response, as a string
     */
    send(payload, timeout = 10000) {
        const result = this.queue.then(() => this.sendNow(payload, timeout));
        this.queue = result.catch(() => { });
        return result;
    }
    async sendNow(payload, timeout) {
        let retried = false;
        for (;;) {
            if (!this.session || Date.now() >= this.session.expires) {
                this.session = await this.handshake(timeout);
            }
            const { cipher, cookie } = this.session;
            const { body, seq } = cipher.encrypt(payload);
            const res = await this.post(`/app/request?seq=${seq}`, body, cookie, timeout);
            if (res.status === 200) {
                return cipher.decrypt(res.body, seq);
            }
            // The device ended the session (e.g. it restarted): handshake again, once
            this.session = null;
            if (retried || (res.status !== 401 && res.status !== 403)) {
                throw new Error(`${this.description}: request failed with HTTP ${res.status}`);
            }
            this.log.debug(`${this.description}: session rejected (HTTP ${res.status}), new handshake`);
            retried = true;
        }
    }
    async handshake(timeout) {
        const localSeed = crypto.randomBytes(16);
        const h1 = await this.post('/app/handshake1', localSeed, undefined, timeout);
        if (h1.status !== 200 || h1.body.length !== 48) {
            throw new Error(`${this.description}: handshake1 failed with HTTP ${h1.status}`);
        }
        const remoteSeed = h1.body.subarray(0, 16);
        const serverHash = h1.body.subarray(16);
        const cookie = h1.cookie && h1.cookie.split(';')[0];
        const configured = this.getCredentials && this.getCredentials();
        const candidates = [
            ...(configured && configured.username ? [configured] : []),
            ...exports.KASA_DEFAULT_CREDENTIALS,
        ];
        const hash = candidates
            .map(authHash)
            .find((h) => sha256(localSeed, h).equals(serverHash));
        if (!hash) {
            throw new Error(`${this.description}: the device did not accept the TP-Link login, check the account in the adapter settings`);
        }
        const h2 = await this.post('/app/handshake2', sha256(remoteSeed, hash), cookie, timeout);
        if (h2.status !== 200) {
            throw new Error(`${this.description}: handshake2 failed with HTTP ${h2.status}`);
        }
        // Renew a minute before the device's session timeout (TIMEOUT=seconds in the cookie)
        const timeoutMatch = /TIMEOUT=(\d+)/i.exec(h1.cookie || '');
        const lifetime = timeoutMatch ? Number(timeoutMatch[1]) : 3600;
        this.log.debug(`${this.description}: handshake done, session ${lifetime} s`);
        return {
            cipher: new KlapCipher(localSeed, remoteSeed, hash),
            cookie,
            expires: Date.now() + Math.max(lifetime - 60, 30) * 1000,
        };
    }
    /**
     * Plain node:http: some devices answer handshake1 with HTTP 400 to fetch/axios requests.
     */
    post(path, body, cookie, timeout) {
        return new Promise((resolve, reject) => {
            const req = http.request({
                method: 'POST',
                hostname: this.host,
                port: this.port,
                path,
                agent: this.agent,
                timeout,
                headers: {
                    Connection: 'Keep-Alive',
                    'Content-Type': 'application/octet-stream',
                    'Content-Length': body.length,
                    ...(cookie ? { Cookie: cookie } : {}),
                },
            }, (res) => {
                const chunks = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('end', () => resolve({
                    status: res.statusCode,
                    body: Buffer.concat(chunks),
                    cookie: (res.headers['set-cookie'] || [])[0],
                }));
                res.on('error', reject);
            });
            req.on('timeout', () => req.destroy(new Error(`${this.description}: timeout`)));
            req.on('error', reject);
            req.end(body);
        });
    }
    close() {
        this.session = null;
        this.agent.destroy();
    }
}
exports.default = KlapConnection;
exports.KlapCipher = KlapCipher;
exports.authHash = authHash;
