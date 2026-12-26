'use strict';

const crypto = require('node:crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Yengil RFC-6455 WebSocket server (tashqi `ws` kutubxonasiz).
 * Barcha qurilmalarga real-vaqt narx, qoldiq, e'lon va buyurtma yangilanishlarini tarqatadi.
 */
function attachWebSocketServer(httpServer, { verifyClientToken }) {
  const clients = new Set();

  function encodeFrame(payloadBuf, opcode = 0x1) {
    const len = payloadBuf.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payloadBuf]);
  }

  function sendJson(client, obj) {
    const { socket } = client;
    if (socket.destroyed || !socket.writable) return;
    try {
      socket.write(encodeFrame(Buffer.from(JSON.stringify(obj), 'utf8'), 0x1));
    } catch {
      clients.delete(client);
    }
  }

  function broadcast(event, data, filterFn = null) {
    const message = encodeFrame(Buffer.from(JSON.stringify({ event, data, ts: Date.now() }), 'utf8'), 0x1);
    for (const client of clients) {
      if (client.socket.destroyed || !client.socket.writable) {
        clients.delete(client);
        continue;
      }
      if (filterFn && !filterFn(client)) continue;
      try {
        client.socket.write(message);
      } catch {
        clients.delete(client);
      }
    }
  }

  httpServer.on('upgrade', (req, socket) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      const key = req.headers['sec-websocket-key'];
      if (!key) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }
      const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );

      const user = verifyClientToken(req, url.searchParams.get('token'));
      const client = { socket, user, alive: true };
      clients.add(client);

      sendJson(client, { event: 'connected', data: { clients: clients.size, role: user?.role || 'guest' } });

      socket.on('data', buf => {
        // Oddiy ping/close/pong qayta ishlash
        if (buf.length < 2) return;
        const opcode = buf[0] & 0x0f;
        if (opcode === 0x8) {
          clients.delete(client);
          try { socket.end(encodeFrame(Buffer.alloc(0), 0x8)); } catch {}
        } else if (opcode === 0x9) {
          // Ping -> Pong
          try { socket.write(encodeFrame(Buffer.alloc(0), 0xa)); } catch {}
        } else if (opcode === 0xa) {
          client.alive = true;
        }
      });

      const cleanup = () => clients.delete(client);
      socket.on('close', cleanup);
      socket.on('error', cleanup);
    } catch {
      try { socket.destroy(); } catch {}
    }
  });

  // Har 30 soniyada ulanishlarni tirik tutish (ping)
  const pingInterval = setInterval(() => {
    const pingFrame = encodeFrame(Buffer.alloc(0), 0x9);
    for (const client of clients) {
      if (client.socket.destroyed || !client.socket.writable) {
        clients.delete(client);
        continue;
      }
      if (!client.alive) {
        clients.delete(client);
        try { client.socket.destroy(); } catch {}
        continue;
      }
      client.alive = false;
      try { client.socket.write(pingFrame); } catch { clients.delete(client); }
    }
  }, 30_000);
  pingInterval.unref();

  return {
    broadcast,
    getClientCount: () => clients.size
  };
}

module.exports = { attachWebSocketServer };
