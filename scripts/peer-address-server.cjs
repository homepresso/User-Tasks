/**
 * The image's `server.js`: records each request's socket address, then starts
 * Next's standalone server (renamed next-server.js in the Dockerfile), so
 * every `node server.js` (Compose, Helm, ECS, Container Apps, Cloud Run) gets
 * it without changing its command.
 *
 * Next itself only fills X-Forwarded-For from the socket when the client sent
 * none, so the app could not tell a forged X-Forwarded-For from a real one on
 * a server exposed directly (pen test SURF-FM-2). Here every request's
 * `x-usertasks-peer` header is overwritten with the TCP peer address (a
 * client-sent copy never survives), and USERTASKS_PEER_HEADER=1 tells
 * lib/client-ip.ts the header is trustworthy in this process. Behind a
 * reverse proxy the peer is the proxy: set TRUSTED_PROXY_HOPS.
 */
'use strict'

const http = require('node:http')
const https = require('node:https')

const PEER_HEADER = 'x-usertasks-peer'

function peerAddress(socket) {
  const address = (socket && socket.remoteAddress) || ''
  // IPv4 clients on a dual-stack listener appear as ::ffff:a.b.c.d.
  return address.startsWith('::ffff:') ? address.slice(7) : address
}

function patch(Server) {
  const emit = Server.prototype.emit
  Server.prototype.emit = function patchedEmit(event, req, ...rest) {
    if ((event === 'request' || event === 'upgrade') && req && req.headers) {
      req.headers[PEER_HEADER] = peerAddress(req.socket)
    }
    return emit.call(this, event, req, ...rest)
  }
}

patch(http.Server)
patch(https.Server)
process.env.USERTASKS_PEER_HEADER = '1'

require('./next-server.js')
