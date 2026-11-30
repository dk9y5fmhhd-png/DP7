'use strict';

const express = require('express');
const multer = require('multer');
const db = require('../db');
const auth = require('../auth');
const settings = require('../settings');
const D = require('../lib/dates');
const importer = require('../lib/import-data');

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 }, // 20 MB
  fileFilter: (req, file, cb) => {
    const ok = /\.(xlsx|xlsm|xls|csv|txt)$/i.test(file.originalname || '');
    if (!ok) {
      return cb(new Error('Only .xlsx, .csv or .txt files are supported.'));
    }
    cb(null, true);
  },
});

const SPLIT = /\s*[\t,;|]\s*|\s{2,}|\s+/;

function parseLine(line) {
  const parts = line.split(SPLIT).filter((p) => p !== '');
  if (!parts.length) return null;
  const username = String(parts[0] || '').trim();
  const mobile = importer.normaliseMobile(parts[1] || '');
  let amount = 0;
  if (parts[2] !== undefined && parts[2] !== '') {
    amount = Number(String(parts[2]).replace(/[₹,\s]/g, ''));
  }
  return { username, mobile, amount: Number.isFinite(amount) ? amount : NaN };
}

function parseBulk(text, fallbackDate) {
  const lines = String(text || '').split(/\r?\n/);
  const rows = [];
  const errors = [];
  lines.forEach((raw, i) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    // header line skip
    if (/^(username|user|name)\b/i.test(trimmed)) return;
    const parsed = parseLine(trimmed);
    if (!parsed) return;
    if (!parsed.username) {
      errors.push({ line: i + 1, text: trimmed, reason: 'Username is empty' });
      return;
    }
    if (parsed.username.length > 60) {
      errors.push({ line: i + 1, text: trimmed, reason: 'Username is longer than 60 characters' });
      return;
    }
    if (!parsed.mobile || parsed.mobile.length < 10) {
      errors.push({ line: i + 1, text: trimmed, reason: 'Mobile number is wrong or missing' });
      return;
    }
    if (!Number.isFinite(parsed.amount) || parsed.amount < 0) {
      errors.push({ line: i + 1, text: trimmed, reason: 'Amount is wrong' });
      return;
    }
    rows.push({ line: i + 1, date: fallbackDate, username: parsed.username, mobile: parsed.mobile, amount: parsed.amount });
  });
  return { rows, errors };
}

async function recentDays() {
  return db.rows(
    `SELECT play_date::text AS d,
            COUNT(*)::int AS entries,
            COUNT(DISTINCT LOWER(username))::int AS clients,
            COALESCE(SUM(amount),0)::float8 AS amount
       FROM deposits
      GROUP BY play_date
      ORDER BY play_date DESC
      LIMIT 14`
  );
}

function render(req, res, status, extra) {
  return recentDays().then((days) =>
    res.status(status).render('adddata', {
      title: 'Add Data',
      page: 'adddata',
      today: extra.today,
      days,
      result: extra.result,
      draft: extra.draft || '',
      tab: extra.tab || 'excel',
    })
  );
}

// Every row is its own deposit — five deposits by one user on one day are five
// rows and all five amounts count. (Until v5.2 a unique index kept only the
// first, so a 13 lakh file showed ~4 lakh.) A repeated upload is caught by
// the file hash in `batch` instead.
async function insertRows(rows, userId, batch) {
  const byDate = new Map();
  for (const r of rows) {
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date).push(r);
  }

  let inserted = 0;
  let skipped = 0;
  let savedTotal = 0;
  const perDate = [];

  for (const [date, list] of [...byDate.entries()].sort()) {
    const out = await db.query(
      `INSERT INTO deposits (play_date, username, mobile, amount, created_by, batch)
       SELECT $1::date, u, m, a, $5, $6
         FROM UNNEST($2::text[], $3::text[], $4::numeric[]) AS t(u, m, a)
       RETURNING amount::float8 AS amount`,
      [date, list.map((r) => r.username), list.map((r) => r.mobile), list.map((r) => r.amount), userId, batch]
    );
    const ok = out.rowCount;
    savedTotal += out.rows.reduce((a, r) => a + Number(r.amount || 0), 0);
    inserted += ok;
    skipped += list.length - ok;
    perDate.push({ date, total: list.length, inserted: ok, skipped: list.length - ok });
  }

  return { inserted, skipped, perDate, savedTotal };
}

/* ------------------------------ preview helpers ------------------------------ */

const os = require('os');
const fsp = require('fs');
const PENDING_DIR = require('path').join(os.tmpdir(), 'dp7-preview');

// A previewed file waits on disk (not in the session — it can be 20 MB) until
// "Save this file" or the next preview. Only the session that previewed it
// can save it.
function savePending(req, batch, file) {
  fsp.mkdirSync(PENDING_DIR, { recursive: true });
  dropPending(req);
  fsp.writeFileSync(require('path').join(PENDING_DIR, `${batch}.bin`), file.buffer);
  req.session.pendingUpload = { batch, name: file.name, at: Date.now() };
}
function loadPending(req, batch) {
  const p = req.session.pendingUpload;
  if (!p || p.batch !== batch || !/^[0-9a-f]{40}$/.test(batch) || Date.now() - p.at > 2 * 60 * 60 * 1000) return null;
  try {
    return { buffer: fsp.readFileSync(require('path').join(PENDING_DIR, `${batch}.bin`)), name: p.name };
  } catch {
    return null;
  }
}
function dropPending(req) {
  const p = req.session.pendingUpload;
  if (!p) return;
  try { fsp.unlinkSync(require('path').join(PENDING_DIR, `${p.batch}.bin`)); } catch { /* gone already */ }
  delete req.session.pendingUpload;
}

/**
 * What the preview shows before anything is saved:
 *  - totals: rows and money that will be saved, and money on rejected lines
 *  - days:   per day — customers, deposits, amount, and what the CRM holds now
 *  - people: per customer per day — number of deposits and their total
 *  - overlap: rows identical (day, username, amount) to deposits already saved
 */
async function summarise(parsed) {
  const fileTotal = parsed.rows.reduce((a, r) => a + (Number(r.amount) || 0), 0);
  const rejectedTotal = parsed.errors.reduce((a, e) => a + (Number(e.amount) || 0), 0);
  const noMobile = parsed.rows.filter((r) => !r.mobile).length;

  const people = new Map();
  const days = new Map();
  for (const r of parsed.rows) {
    const k = `${r.date}|${r.username.toLowerCase()}`;
    const p = people.get(k) || { date: r.date, username: r.username, deposits: 0, amount: 0 };
    p.deposits += 1;
    p.amount += Number(r.amount) || 0;
    people.set(k, p);
    const d = days.get(r.date) || { date: r.date, users: new Set(), deposits: 0, amount: 0 };
    d.users.add(r.username.toLowerCase());
    d.deposits += 1;
    d.amount += Number(r.amount) || 0;
    days.set(r.date, d);
  }

  const dates = [...days.keys()];
  const before = await db.rows(
    `SELECT play_date::text AS d, COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::float8 AS amount
       FROM deposits WHERE play_date = ANY($1::date[]) GROUP BY play_date`,
    [dates]
  );
  const crm = new Map(before.map((b) => [b.d, b]));

  // Identical deposits already saved: count matches per (day, user, amount).
  const existing = await db.rows(
    `SELECT play_date::text AS d, LOWER(username) AS u, amount::float8 AS a, COUNT(*)::int AS n
       FROM deposits WHERE play_date = ANY($1::date[]) GROUP BY 1, 2, 3`,
    [dates]
  );
  const have = new Map(existing.map((e) => [`${e.d}|${e.u}|${e.a}`, e.n]));
  const want = new Map();
  for (const r of parsed.rows) {
    const k = `${r.date}|${r.username.toLowerCase()}|${Number(r.amount)}`;
    want.set(k, (want.get(k) || 0) + 1);
  }
  let overlapRows = 0;
  let overlapAmount = 0;
  for (const [k, n] of want) {
    const m = Math.min(n, have.get(k) || 0);
    overlapRows += m;
    overlapAmount += m * Number(k.split('|')[2]);
  }

  return {
    fileTotal,
    rejectedTotal,
    noMobile,
    users: new Set(parsed.rows.map((r) => r.username.toLowerCase())).size,
    overlap: { rows: overlapRows, amount: overlapAmount },
    days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map((d) => ({
      date: d.date,
      users: d.users.size,
      deposits: d.deposits,
      amount: d.amount,
      crmBefore: crm.has(d.date) ? crm.get(d.date).amount : 0,
    })),
    people: [...people.values()].sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount),
  };
}

router.get('/', auth.requirePage('adddata'), async (req, res, next) => {
  try {
    await render(req, res, 200, { today: D.todayISO(), result: null });
  } catch (err) {
    next(err);
  }
});

// File upload ya paste — dono ek hi handler se
router.post('/', auth.requirePage('adddata'), (req, res, next) => {
  upload.single('file')(req, res, async (uploadErr) => {
    if (uploadErr) {
      req.session.flash = {
        type: 'error',
        message:
          uploadErr.code === 'LIMIT_FILE_SIZE'
            ? 'The file is over 20 MB — upload it in smaller parts.'
            : uploadErr.message,
      };
      return res.redirect('/add-data');
    }
    try {
      if (!auth.verifyCsrf(req)) return auth.rejectCsrf(res);

      const playDate = D.isDate(req.body.play_date) ? req.body.play_date : D.todayISO();
      const dryRun = req.body.dry === '1';
      const draft = String(req.body.rows || '');

      // "Save this file" on the preview sends back the file it previewed, so
      // what is saved is exactly what was checked.
      let file = req.file ? { buffer: req.file.buffer, name: req.file.originalname } : null;
      if (!file && req.body.pending) {
        file = loadPending(req, String(req.body.pending));
        if (!file) {
          req.session.flash = { type: 'error', message: 'That preview has expired — choose the file again.' };
          return res.redirect('/add-data');
        }
      }
      const mode = file ? 'file' : 'paste';

      let parsed = { rows: [], errors: [], sheet: null, sheets: [], headerMap: null, usedDateColumn: false };

      if (mode === 'file') {
        parsed = await importer.parseFile(file.buffer, file.name, playDate);
      } else {
        const p = parseBulk(draft, playDate);
        parsed.rows = p.rows;
        parsed.errors = p.errors;
      }

      const base = {
        today: playDate,
        draft: dryRun && mode === 'paste' ? draft : '',
        tab: mode,
      };

      if (!parsed.rows.length) {
        return render(req, res, 400, {
          ...base,
          result: {
            dryRun, playDate, mode, empty: true, noHeader: Boolean(parsed.noHeader),
            fileName: file ? file.name : null,
            sheet: parsed.sheet, sheets: parsed.sheets,
            headerMap: parsed.headerMap,
            usedDateColumn: parsed.usedDateColumn,
            inserted: 0, skipped: 0,
            errors: parsed.errors,
          },
        });
      }

      // The same file (or the same pasted text) twice would count every deposit twice.
      const batch = require('crypto').createHash('sha256')
        .update(file ? file.buffer : Buffer.from(draft.trim(), 'utf8'))
        .digest('hex').slice(0, 40);
      const earlier = await db.row(
        `SELECT COUNT(*)::int AS rows, MIN(created_at) AS at FROM deposits WHERE batch = $1`, [batch]
      );
      const summary = await summarise(parsed);

      if (!dryRun && earlier && earlier.rows > 0) {
        return render(req, res, 409, {
          ...base,
          result: {
            dryRun: false, mode, playDate, blocked: true,
            fileName: file ? file.name : null,
            batchRows: earlier.rows, batchAt: earlier.at,
            inserted: 0, skipped: 0, errors: [], totalRows: parsed.rows.length, ...summary,
          },
        });
      }

      // Same deposits already in the CRM from another file (a re-saved copy,
      // a renamed file): saving needs an explicit "these are new" tick.
      if (!dryRun && summary.overlap.rows > 0 && req.body.confirm_overlap !== '1') {
        if (file) savePending(req, batch, file);
        return render(req, res, 409, {
          ...base,
          result: {
            dryRun: true, mode, playDate, needsConfirm: true, pending: file ? batch : null,
            fileName: file ? file.name : null,
            sheet: parsed.sheet, sheets: parsed.sheets, headerMap: parsed.headerMap,
            usedDateColumn: parsed.usedDateColumn,
            inserted: 0, skipped: 0, errors: parsed.errors,
            parsed: parsed.rows.slice(0, 200), totalRows: parsed.rows.length, ...summary,
          },
        });
      }

      let saved = { inserted: 0, skipped: 0, perDate: [], savedTotal: 0 };
      if (!dryRun) {
        saved = await insertRows(parsed.rows, req.session.user.id, batch);
        dropPending(req);
        // customer master ko naye deposits se sync karo
        try { await require('../lib/customers').syncCustomers(); } catch (e) { console.error('[sync]', e.message); }
        await auth.audit(
          req,
          'add_data',
          `mode=${mode} file=${file ? file.name : 'paste'} inserted=${saved.inserted} total=${saved.savedTotal}`
            + (summary.overlap.rows ? ` overlap_confirmed=${summary.overlap.rows}` : '')
        );
        // What the CRM now holds for each day of the file (all uploads together).
        const after = await db.rows(
          `SELECT play_date::text AS d, COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::float8 AS amount
             FROM deposits WHERE play_date = ANY($1::date[]) GROUP BY play_date`,
          [summary.days.map((d) => d.date)]
        );
        const byDay = new Map(after.map((a) => [a.d, a]));
        for (const d of summary.days) d.crmNow = byDay.get(d.date) ? byDay.get(d.date).amount : 0;
      } else if (file && !(earlier && earlier.rows > 0)) {
        savePending(req, batch, file);
      }

      const dates = [...new Set(parsed.rows.map((r) => r.date))].sort();

      return render(req, res, 200, {
        ...base,
        draft: '',
        result: {
          dryRun,
          mode,
          playDate,
          pending: dryRun && file ? batch : null,
          fileName: file ? file.name : null,
          sheet: parsed.sheet,
          sheets: parsed.sheets,
          headerMap: parsed.headerMap,
          usedDateColumn: parsed.usedDateColumn,
          dates,
          inserted: saved.inserted,
          skipped: saved.skipped,
          perDate: saved.perDate,
          errors: parsed.errors,
          parsed: parsed.rows.slice(0, 200),
          totalRows: parsed.rows.length,
          ...summary,
          savedTotal: saved.savedTotal,
          alreadyUploaded: dryRun && earlier && earlier.rows > 0 ? earlier.rows : 0,
        },
      });
    } catch (err) {
      if (err && /xlsx|zip|corrupt|End of data|Invalid/i.test(err.message || '')) {
        req.session.flash = {
          type: 'error',
          message:
            'Could not read the file. In Excel use File → Save As → "Excel Workbook (.xlsx)" and upload again.',
        };
        return res.redirect('/add-data');
      }
      next(err);
    }
  });
});

// Poora din delete — T-PIN ke saath
router.post('/delete-day', auth.requirePage('adddata'), async (req, res, next) => {
  try {
    const playDate = req.body.play_date;
    const pin = String(req.body.pin || '').trim();
    const realPin = String(await settings.get('delete_pin', '969696'));

    if (!D.isDate(playDate)) {
      req.session.flash = { type: 'error', message: 'The date is wrong.' };
      return res.redirect('/add-data');
    }
    if (pin !== realPin) {
      req.session.flash = { type: 'error', message: 'Wrong T-PIN. Nothing was deleted.' };
      return res.redirect('/add-data');
    }
    const out = await db.query('DELETE FROM deposits WHERE play_date = $1', [playDate]);
    await auth.audit(req, 'delete_day', `date=${playDate} rows=${out.rowCount}`);
    req.session.flash = { type: 'success', message: `Deleted ${out.rowCount} entries from ${playDate}.` };
    res.redirect('/add-data');
  } catch (err) {
    next(err);
  }
});

module.exports = router;


