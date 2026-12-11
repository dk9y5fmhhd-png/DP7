'use strict';

/* After signing in, a person lands on the page they asked for — never on
   /favicon.ico, an image, a script or a JSON address the browser asked for on
   its own. And /favicon.ico itself exists.

   Run on a throw-away database:
   DATABASE_URL=…/dp7_t2 SMOKE_LOGIN=admin SMOKE_PASSWORD=… node tests/login-return.js */

process.env.PORT = process.env.PORT || '3991';
require('dotenv').config();

if (!/\/dp7_(t|e2e|test)[a-z0-9_]*(\?|$)/i.test(process.env.DATABASE_URL || '')) {
  console.error('Refusing to run: point DATABASE_URL at a throwaway test database (dp7_t…).');
  process.exit(2);
}

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const HTML = { accept: 'text/html,application/xhtml+xml' };

function session() {
  const jar = new Map();
  const req = async (path, opts = {}) => {
    const headers = { ...(opts.headers || {}) };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(BASE + path, { ...opts, headers, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return { status: res.status, text: await res.text(), location: res.headers.get('location'), type: res.headers.get('content-type') };
  };
  const post = (path, fields, token) => {
    const body = new URLSearchParams();
    body.append('csrf_token', token);
    for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => body.append(k, x));
    return req(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  };
  return { req, post };
}
const csrf = (html) => (html.match(/name="csrf_token" value="([^"]+)"/) || [])[1];

const results = [];
const check = (name, ok, extra = '') => {
  results.push(!!ok);
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`);
};

// Ask for something while signed out, then sign in; where does login send us?
async function landing(first, headers) {
  const s = session();
  await s.req(first, { headers });
  const page = await s.req('/login');
  const out = await s.post('/login', {
    login_id: process.env.SMOKE_LOGIN || 'admin', password: process.env.SMOKE_PASSWORD || 'admin123',
  }, csrf(page.text));
  return out;
}

async function main() {
  require('../src/server');
  await new Promise((r) => setTimeout(r, 2500));

  const s = session();
  const ico = await s.req('/favicon.ico');
  check('/favicon.ico exists', ico.status === 200 && /image/.test(ico.type || ''), `${ico.status} ${ico.type}`);

  let out = await landing('/favicon.ico', {});
  check('asking for /favicon.ico before login does not become the first page',
    out.status === 302 && !/favicon/.test(out.location || ''), out.location);
  out = await landing('/notifications/unread.json', { accept: 'application/json' });
  check('a JSON address is not remembered', out.status === 302 && !/unread\.json/.test(out.location || ''), out.location);
  out = await landing('/style.css', { accept: 'text/css' });
  check('a stylesheet is not remembered', !/style\.css/.test(out.location || ''), out.location);

  out = await landing('/customers', HTML);
  check('a page the person opened is remembered', out.status === 302 && out.location === '/customers', out.location);
  out = await landing('/customers?status=inactive', HTML);
  check('  with its filters', out.location === '/customers?status=inactive', out.location);

  out = await landing('/', HTML);
  check('plain sign-in goes to the normal first page', out.status === 302 && !/favicon/.test(out.location || ''), out.location);

  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
