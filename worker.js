/* ===========================================================================
   Wax Music Lounge — weekly board Worker
   ---------------------------------------------------------------------------
   Serves the dashboard page, holds the venue's weekly figures, and keeps them
   current from the published Google Sheet.

   Nothing in here writes to any of the venue's systems. The only outbound call
   it ever makes is a plain read of the published sheet link.

   Storage (KV binding TOKENS):
     auth:pass      { salt, hash }   the dashboard password, hashed
     auth:secret    string           session signing key, generated on first run
     board:data     JSON             the weekly figures the page draws
     board:meta     { lastSync, source, rows }
   Secrets (set in Cloudflare → Settings → Variables and Secrets):
     SHEET_CSV_URL     the published-to-web link for the numbers tab (optional)
     INGEST_TOKEN      upload code, only needed for the manual upload rung
     DASHBOARD_PASSCODE optional override for the password
   =========================================================================== */

import DASHBOARD_HTML from './dashboard.html';
import SEED from './seed.js';

const enc = new TextEncoder();

/* ---------- small helpers ------------------------------------------------ */

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });

const html = (body, status = 200) =>
  new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });

const bytesToHex = (buf) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256Hex(str) {
  return bytesToHex(await crypto.subtle.digest('SHA-256', enc.encode(str)));
}

/* Constant-time-ish comparison so a wrong password can't be timed out. */
function sameString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function randomHex(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return bytesToHex(a.buffer);
}

/* ---------- sessions ----------------------------------------------------- */

async function sessionSecret(env) {
  let s = await env.TOKENS.get('auth:secret');
  if (!s) {
    s = randomHex(32);
    await env.TOKENS.put('auth:secret', s);
  }
  return s;
}

async function signSession(env, expiry) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(await sessionSecret(env)),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode('session:' + expiry));
  return expiry + '.' + bytesToHex(sig);
}

async function validSession(env, cookieHeader) {
  const raw = (cookieHeader || '')
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith('wax_session='));
  if (!raw) return false;
  const value = decodeURIComponent(raw.slice('wax_session='.length));
  const [expiry] = value.split('.');
  if (!expiry || Number(expiry) < Date.now()) return false;
  return sameString(value, await signSession(env, expiry));
}

function sessionCookie(value) {
  const thirtyDays = 60 * 60 * 24 * 30;
  return `wax_session=${encodeURIComponent(value)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${thirtyDays}`;
}

/* ---------- the password ------------------------------------------------- */

async function storedPassword(env) {
  const raw = await env.TOKENS.get('auth:pass');
  return raw ? JSON.parse(raw) : null;
}

async function passwordIsSet(env) {
  if (env.DASHBOARD_PASSCODE) return true;
  return (await storedPassword(env)) !== null;
}

async function setPassword(env, passcode) {
  const salt = randomHex(16);
  const hash = await sha256Hex(salt + ':' + passcode);
  await env.TOKENS.put('auth:pass', JSON.stringify({ salt, hash }));
}

async function passwordMatches(env, passcode) {
  if (env.DASHBOARD_PASSCODE && sameString(env.DASHBOARD_PASSCODE, passcode)) return true;
  const rec = await storedPassword(env);
  if (!rec) return false;
  return sameString(rec.hash, await sha256Hex(rec.salt + ':' + passcode));
}

/* ---------- the figures -------------------------------------------------- */

async function loadBoard(env) {
  const stored = await env.TOKENS.get('board:data');
  const metaRaw = await env.TOKENS.get('board:meta');
  if (stored) {
    return { data: JSON.parse(stored), meta: metaRaw ? JSON.parse(metaRaw) : {} };
  }
  /* Nothing pulled yet — fall back to the figures taken from the workbook when
     the board was built, so the dashboard is never blank. */
  return {
    data: SEED,
    meta: { source: 'workbook', lastSync: null, rows: (SEED.weeks || []).length },
  };
}

async function saveBoard(env, data, source) {
  await env.TOKENS.put('board:data', JSON.stringify(data));
  await env.TOKENS.put(
    'board:meta',
    JSON.stringify({ source, lastSync: new Date().toISOString(), rows: (data.weeks || []).length }),
  );
}

/* ---------- reading the sheet -------------------------------------------- */

/* Splits one CSV line, honouring quoted fields that contain commas. */
function splitCsvLine(line) {
  const out = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(field); field = ''; }
    else field += ch;
  }
  out.push(field);
  return out;
}

const cleanNumber = (v) => {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/[$,\s%]/g, '').trim();
  if (s === '' || s === '-' || s === '—') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

/* Column headings we understand, in the venue's own language. Anything the
   sheet adds that isn't listed here is simply ignored, so the partner can keep
   working the way he already does. */
const COLUMN_MAP = {
  'week': 'weeks', 'week commencing': 'weeks', 'week beginning': 'weeks', 'date': 'weeks',
  'revenue': 'totalRev', 'total revenue': 'totalRev', 'takings': 'totalRev',
  'drink revenue': 'drinkRev', 'bar revenue': 'drinkRev',
  'food revenue': 'foodRev',
  'guests': 'guestsFull', 'total guests': 'guestsFull',
  'drinks': 'drinks', 'no. of drinks': 'drinks', 'number of drinks': 'drinks',
  'entertainment expense': 'entExp', 'entertainment cost': 'entExp',
  'ticket revenue': 'ticketRev', 'tickets': 'ticketRev',
  'staff cost': 'barStaff', 'bar staff cost': 'barStaff', 'wages': 'barStaff',
  'hours': 'hours', 'total hours': 'hours',
  'cash': 'cash', 'cash banked': 'cash', 'weekly cash': 'cash',
  'last year revenue': 'revPrevYear', 'prev year revenue': 'revPrevYear',
  'target revenue': 'targetRev', 'target guests': 'targetGuests',
};

const DAY_NAMES = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const properDay = (d) => d.charAt(0).toUpperCase() + d.slice(1);

/* Turns "13/07/2026", "2026-07-13" or "13 Jul 2026" into an ISO date string. */
function normaliseDate(value) {
  if (!value) return null;
  const s = String(value).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return null;
}

/* Reads the published sheet: one row per week, headings across the top. */
function parseSheetCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length < 2) throw new Error('The sheet came back with no rows in it.');

  const headers = splitCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const out = { revByDay: {}, guestsByDay: {} };
  const series = new Set(Object.values(COLUMN_MAP));
  series.forEach((k) => { out[k] = []; });
  DAY_NAMES.forEach((d) => {
    out.revByDay[properDay(d)] = [];
    out.guestsByDay[properDay(d)] = [];
  });

  for (let r = 1; r < lines.length; r++) {
    const cells = splitCsvLine(lines[r]);
    const row = {};
    headers.forEach((h, i) => { row[h] = cells[i]; });

    const week = normaliseDate(row['week'] || row['week commencing'] || row['week beginning'] || row['date']);
    if (!week) continue;

    out.weeks.push(week);
    Object.entries(COLUMN_MAP).forEach(([heading, key]) => {
      if (key === 'weeks') return;
      if (heading in row && out[key].length < out.weeks.length) {
        out[key].push(cleanNumber(row[heading]));
      }
    });
    /* Any series the sheet doesn't carry gets a blank for this week, so every
       list stays the same length as the week list. */
    series.forEach((k) => {
      if (k !== 'weeks' && out[k].length < out.weeks.length) out[k].push(null);
    });

    DAY_NAMES.forEach((d) => {
      out.revByDay[properDay(d)].push(cleanNumber(row[d] ?? row[d + ' revenue'] ?? row[d + ' takings']));
      out.guestsByDay[properDay(d)].push(cleanNumber(row[d + ' guests']));
    });
  }

  if (!out.weeks.length) throw new Error('No weeks were found in the sheet.');
  return out;
}

async function pullSheet(env) {
  const url = env.SHEET_CSV_URL;
  if (!url) return { ok: false, plain: 'The sheet link has not been added yet.' };
  try {
    const res = await fetch(url, { cf: { cacheTtl: 0 } });
    if (!res.ok) {
      return { ok: false, plain: `The sheet did not open (it replied ${res.status}). Check the link is still published.` };
    }
    const text = await res.text();
    const data = parseSheetCsv(text);
    await saveBoard(env, data, 'sheet');
    return { ok: true, rows: data.weeks.length };
  } catch (err) {
    return { ok: false, plain: 'The sheet opened but could not be read: ' + err.message };
  }
}

/* ---------- the small screens the Worker draws itself -------------------- */

function screen(title, intro, buttonLabel, action, extra = '') {
  return html(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>
 body{margin:0;min-height:100vh;display:grid;place-items:center;background:#141019;color:#EFE9F5;
   font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
 .box{width:min(380px,90vw);background:#1D1826;border:1px solid #312942;border-radius:6px;padding:30px}
 h1{font-size:15px;letter-spacing:.2em;text-transform:uppercase;margin:0 0 6px;color:#E8B04B}
 p{color:#9C90B0;font-size:13px;line-height:1.55;margin:0 0 18px}
 input{width:100%;padding:11px 12px;background:#141019;border:1px solid #312942;border-radius:4px;
   color:#EFE9F5;font-size:15px;box-sizing:border-box}
 button{width:100%;margin-top:12px;padding:11px;background:#E8B04B;border:0;border-radius:4px;
   font-size:14px;font-weight:600;color:#141019;cursor:pointer}
 .err{color:#E2685F;font-size:13px;margin-top:12px;min-height:18px}
</style></head><body><div class="box">
<h1>Wax Music Lounge</h1><p>${intro}</p>
<input id="p" type="password" autocomplete="current-password" placeholder="Password">
${extra}
<button id="go">${buttonLabel}</button><div class="err" id="e"></div>
<script>
 const go=document.getElementById('go'),p=document.getElementById('p'),e=document.getElementById('e');
 async function submit(){
   e.textContent='';
   const r=await fetch('${action}',{method:'POST',headers:{'content-type':'application/json'},
     body:JSON.stringify({passcode:p.value})});
   if(r.ok){location.href='/';}
   else{const d=await r.json().catch(()=>({}));e.textContent=d.plain||'That did not work. Try again.';}
 }
 go.addEventListener('click',submit);
 p.addEventListener('keydown',ev=>{if(ev.key==='Enter')submit();});
</script></div></body></html>`);
}

/* ---------- routing ------------------------------------------------------ */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (!env.TOKENS) {
      return html('<h1>Storage is not connected yet</h1><p>The dashboard\'s storage has not finished setting up. Try again in a minute.</p>', 503);
    }

    const hasPassword = await passwordIsSet(env);
    const signedIn = await validSession(env, request.headers.get('cookie'));

    /* --- setting the password, first run only --- */
    if (path === '/api/set-password' && request.method === 'POST') {
      if (hasPassword) return json({ plain: 'A password is already set for this dashboard.' }, 400);
      const body = await request.json().catch(() => ({}));
      const passcode = (body.passcode || '').trim();
      if (passcode.length < 6) return json({ plain: 'Please choose at least six characters.' }, 400);
      await setPassword(env, passcode);
      const expiry = Date.now() + 1000 * 60 * 60 * 24 * 30;
      return json({ ok: true }, 200, { 'set-cookie': sessionCookie(await signSession(env, expiry)) });
    }

    /* --- signing in --- */
    if (path === '/api/login' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      if (!(await passwordMatches(env, (body.passcode || '').trim()))) {
        return json({ plain: 'That password did not match.' }, 401);
      }
      const expiry = Date.now() + 1000 * 60 * 60 * 24 * 30;
      return json({ ok: true }, 200, { 'set-cookie': sessionCookie(await signSession(env, expiry)) });
    }

    if (path === '/api/logout') {
      return json({ ok: true }, 200, { 'set-cookie': 'wax_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' });
    }

    /* --- the upload rung: keeps its own code, no session needed --- */
    if (path === '/api/ingest' && request.method === 'POST') {
      const auth = request.headers.get('authorization') || '';
      if (!env.INGEST_TOKEN || !sameString(auth, 'Bearer ' + env.INGEST_TOKEN)) {
        return json({ plain: 'That upload code was not recognised.' }, 401);
      }
      try {
        const data = parseSheetCsv(await request.text());
        await saveBoard(env, data, 'upload');
        return json({ ok: true, weeks: data.weeks.length });
      } catch (err) {
        return json({ plain: 'That file could not be read: ' + err.message }, 400);
      }
    }

    /* Everything below needs someone signed in. */
    if (!hasPassword) {
      return screen(
        'Set your dashboard password',
        'Choose a password for this dashboard. You will type it each time you open the board, so pick something you and your partner will both remember.',
        'Set password', '/api/set-password',
      );
    }
    if (!signedIn) {
      return screen('Wax Music Lounge', 'Enter your dashboard password.', 'Open the board', '/api/login');
    }

    /* --- the figures the page draws --- */
    if (path === '/api/data') {
      if (url.searchParams.get('refresh') === '1' && env.SHEET_CSV_URL) {
        await pullSheet(env);
      }
      const { data, meta } = await loadBoard(env);
      return json({ data, meta, sheetConnected: Boolean(env.SHEET_CSV_URL) }, 200, {
        'cache-control': 'no-store',
      });
    }

    /* --- ask the sheet for the latest, on demand --- */
    if (path === '/api/sync' && request.method === 'POST') {
      const result = await pullSheet(env);
      return json(result, result.ok ? 200 : 400);
    }

    if (path === '/' || path === '/index.html') {
      /* Freshen from the sheet in the background so opening the board is never
         slow; the page already has yesterday's copy to draw immediately. */
      if (env.SHEET_CSV_URL) ctx.waitUntil(pullSheet(env));
      return html(DASHBOARD_HTML);
    }

    return new Response('Not found', { status: 404 });
  },

  /* Cloudflare calls this on the schedule set in wrangler.toml, so the board
     keeps itself current without anyone opening it. */
  async scheduled(event, env, ctx) {
    ctx.waitUntil(pullSheet(env));
  },
};
// EOF worker.js
