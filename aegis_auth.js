'use strict';

const fs = require('node:fs');
const http = require('node:http');

const SDK_PATH = '/opt/aegis-gate/sdk/aegis-node.mjs';

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function verifyViaHttp({ aegisUrl, appSlug, method, path, cookie, token, clientIp }) {
  return new Promise((resolve, reject) => {
    const target = new URL('/api/v1/verify', aegisUrl);
    const payload = JSON.stringify({ appSlug, method, path, cookie, token, clientIp });
    const req = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port || 7700),
        path: target.pathname,
        method: 'POST',
        timeout: 2500,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('AegisGate verification timeout'));
    });
    req.on('error', (err) => {
      req.destroy();
      reject(err);
    });
    req.write(payload);
    req.end();
  });
}

class FallbackAegisClient {
  constructor({ appSlug, aegisUrl = 'http://127.0.0.1:7700', publicRedirectUrl = '', failOpen = false } = {}) {
    this.appSlug = appSlug;
    this.aegisUrl = aegisUrl;
    this.publicRedirectUrl = publicRedirectUrl;
    this.failOpen = failOpen;
  }

  getRedirectBase(req) {
    if (this.publicRedirectUrl) return this.publicRedirectUrl;
    const hostHeader = (req.headers.host || '127.0.0.1').split(':')[0];
    return `http://${hostHeader}:7700`;
  }

  async authorizeIncoming(req) {
    const cookies = parseCookies(req.headers.cookie);
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
    const token = bearer || cookies.aegis_jwt || null;
    const reqPath = (req.url || '/').split('?')[0];
    const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || '127.0.0.1';

    try {
      return await verifyViaHttp({
        aegisUrl: this.aegisUrl,
        appSlug: this.appSlug,
        method: req.method || 'GET',
        path: reqPath,
        cookie: req.headers.cookie || '',
        token,
        clientIp
      });
    } catch (err) {
      if (this.failOpen) {
        return { allowed: true, accessLevel: 'fail_open', user: null, reason: err.message };
      }
      return { allowed: false, statusCode: 503, accessLevel: 'unavailable', reason: `AegisGate unavailable: ${err.message}` };
    }
  }

  getPublicOrigin(req) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() ||
      (String(req.headers['cf-visitor'] || '').includes('"https"') ? 'https' : 'http');
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1:3001').split(',')[0].trim();
    return `${proto}://${host}`;
  }

  async verifyNodeHttp(req, res) {
    const verdict = await this.authorizeIncoming(req);
    if (verdict.allowed) {
      req.aegisUser = verdict.user;
      req.aegisAccessLevel = verdict.accessLevel;
      return true;
    }
    const wantsHtml = (req.headers.accept || '').includes('text/html') && !(req.url || '').startsWith('/api');
    if (verdict.statusCode === 401 && wantsHtml) {
      const backUrl = encodeURIComponent(`${this.getPublicOrigin(req)}${req.url || '/'}`);
      res.writeHead(302, { Location: `${this.getRedirectBase(req)}/?next=${backUrl}` });
      res.end();
      return false;
    }
    res.writeHead(verdict.statusCode || 403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: verdict.reason || 'Access denied by AegisGate', accessLevel: verdict.accessLevel }));
    return false;
  }
}

async function createAegisClient(options) {
  if (fs.existsSync(SDK_PATH)) {
    try {
      const { AegisClient } = await import(SDK_PATH);
      return new AegisClient(options);
    } catch (err) {
      console.warn('Failed to load AegisGate SDK, using built-in client:', err.message);
    }
  }
  return new FallbackAegisClient(options);
}

module.exports = { createAegisClient };
