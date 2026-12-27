// lib/internalListener.js - A port that answers one path to a caller with a token, and nothing else
'use strict';

const http = require('http');
const { timingSafeTokenEqual } = require('./network');

/**
 * An internal listener takes every interface: in a cluster its caller reaches it at the pod's address, and a network
 * policy decides who may.
 */
const INTERNAL_BIND_HOST = '0.0.0.0';

/** The token of an `Authorization: Bearer <token>` header, or ''. */
function bearerToken(authorization) {
    const text = typeof authorization === 'string' ? authorization.trim() : '';
    return text.toLowerCase().startsWith('bearer ') ? text.slice(7).trim() : '';
}

function endEmpty(res, status, headers = {}) {
    res.writeHead(status, { ...headers, 'Content-Length': 0 });
    res.end();
}

/**
 * A server that answers only `GET <path>` that sends `Authorization: Bearer <token>`, with what `answer()` returns.
 * Another path or method gets 404 and a missing or wrong token 401, both with no body, so a caller without the token
 * learns nothing but that the listener exists. `answer()` throwing gives 500 without a body; `onError` gets the error.
 * Every answer is `no-store`, and none carries CORS headers: a program reads it, never a page. Request headers other
 * than the token are not read, so nothing a caller says about itself or another client is believed.
 *
 * @param {object} options
 * @param {string} options.path
 * @param {string} options.token
 * @param {() => { contentType: string, body: string }} options.answer
 * @param {(error: any) => void} options.onError
 */
function createInternalListener({ path, token, answer, onError }) {
    return http.createServer((req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (req.method !== 'GET' || String(req.url || '').split('?')[0] !== path) {
            endEmpty(res, 404);
            return;
        }
        if (!timingSafeTokenEqual(bearerToken(req.headers.authorization), token)) {
            endEmpty(res, 401, { 'WWW-Authenticate': 'Bearer' });
            return;
        }
        let reply;
        try {
            reply = answer();
        } catch (err) {
            onError(err);
            endEmpty(res, 500);
            return;
        }
        res.writeHead(200, { 'Content-Type': reply.contentType, 'Content-Length': Buffer.byteLength(reply.body) });
        res.end(reply.body);
    });
}

module.exports = { INTERNAL_BIND_HOST, createInternalListener };
