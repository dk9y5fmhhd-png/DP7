'use strict';

const express = require('express');
const db = require('../db');
const CAD = require('../lib/cadence');
const auth = require('../auth');
const C = require('../lib/customers');
const R = require('../lib/remarks');
const D = require('../lib/dates');
const V = require('../lib/vip-access');
const F = require('../lib/finance');
const { paginate } = require('../lib/paging');


// Deposit / withdrawal / net for the customers on one page of a calling list.
async function money(user, rows) {
  const on = auth.can(user, 'finance');
  if (!on) return { finOn: false, fin: new Map() };
  return { finOn: true, fin: await F.figuresFor(rows.map((r) => r.username), await F.start(), F.month()) };
}

const router = express.Router();

const PRIORITIES = ['PD', 'P1', 'P2', 'P3', 'P4'];

async function callerList() {
  return db.rows(
    `SELECT id, name FROM users
      WHERE role = 'super_admin' OR is_staff_role(role) OR page_access && ARRAY['mycalls','all']
      ORDER BY name`
  );
}

/* --------------------------- calling lists (admin) --------------------------- */

router.get('/', auth.requirePage('priority'), async (req, res, next) => {
  try {
    const priority = PRIORITIES.includes(req.query.p) ? req.query.p : 'P1';
    const today = D.todayISO();
    const me = req.session.user;
    const admin = auth.seesAll(me);

    // caller ko poora master nahi — sirf apne assigned customers
    const caller = admin && req.query.caller ? Number(req.query.caller) : null;
    const onlyFree = admin && req.query.free === '1';

    // Search: finds a customer by User ID or mobile in any priority list, so an
    // agent does not have to guess which tab the customer is in.
    const q = String(req.query.q || '').trim().slice(0, 60);
    const searching = q.length > 0;

    const params = [searching ? null : priority];
    let extra = '';
    if (searching) {
      params.push(`%${q.toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c)}%`);
      extra += ` AND (LOWER(b.username) LIKE $${params.length} OR b.mobile LIKE $${params.length})`;
    }
    if (admin) {
      if (caller) { params.push(caller); extra += ` AND b.assigned_to = $${params.length}`; }
      if (onlyFree) extra += ' AND b.assigned_to IS NULL';
    } else {
      params.push(me.id);
      extra += ` AND b.assigned_to = $${params.length} AND ${V.ownedVisibleSql('b', `$${params.length}`)} AND ${C.callableSql('b')}`;
    }

    const total = Number(await db.value(
      `SELECT COUNT(*)::int FROM customer_board b
        WHERE ($1::text IS NULL OR b.priority::text = $1::text) ${extra}`, params));
    const pg = paginate(req, total);

    const rows = await db.rows(
      `SELECT b.*, u.name AS caller_name,
              lf.action_type AS last_remark, lf.follow_up_on, lf.outcome AS last_outcome
         FROM customer_board b
         LEFT JOIN users u ON u.id = b.assigned_to
         LEFT JOIN latest_followup lf ON lf.uname = LOWER(b.username)
        WHERE ($1::text IS NULL OR b.priority::text = $1::text) ${extra}
        ORDER BY
          CASE WHEN lf.follow_up_on IS NOT NULL AND lf.follow_up_on < CURRENT_DATE THEN 0 ELSE 1 END,
          b.deposit_count DESC, b.days_inactive ASC, b.id ASC
        LIMIT ${pg.per} OFFSET ${pg.offset}`,
      params
    );

    const counts = await db.rows(
      `SELECT priority, COUNT(*)::int AS c,
              COUNT(*) FILTER (WHERE assigned_to IS NULL)::int AS free
         FROM customer_board b
        WHERE ${admin ? 'TRUE' : `b.assigned_to = $1 AND ${V.ownedVisibleSql('b', '$1')} AND ${C.callableSql('b')}`}
        GROUP BY priority ORDER BY priority`,
      admin ? [] : [me.id]
    );

    const { finOn, fin } = await money(req.session.user, rows);
    res.render('priority', {
      finOn, fin,
      title: 'Calling List',
      page: 'priority',
      rows: rows.map((r) => ({ ...r, mobile_shown: C.maskMobile(r.mobile) })),
      priority, counts: new Map(counts.map((c) => [c.priority, c])),
      filters: { caller: caller || '', free: onlyFree },
      q, pg,
      isAdmin: admin,
      callers: admin || auth.can(me, 'customers.assign') ? await callerList() : [],
      labels: { VIP_LABEL: C.VIP_LABEL, PRIORITY_LABEL: C.PRIORITY_LABEL },
      today,
      roleWeights: {
        PD: 'ID created with no deposit yet — first in queue',
        P1: 'VIP inactive + recently inactive (14 days)',
        P2: 'Normal inactive + new customer',
        P3: 'Reactivated — active again',
      },
    });
  } catch (err) {
    next(err);
  }
});

/* --------------------------- daily target --------------------------- */

const DEFAULT_TARGET = 40;

// Har tab ka apna target: "No deposit" ke liye nodep_target,
// "Deposited" ke liye dep_target. Done bhi usi tab ke customers ka ginte hain —
// warna no-deposit me 20 call karke deposited tab bhi "20/35 poora" dikha deta.
async function targetInfo(userId, tab = 'nodep') {
  const scope = tab === 'dep' ? 'dep' : 'nodep';
  const col = scope === 'dep' ? 'dep_target' : 'nodep_target';

  const target = Number(
    await db.value(`SELECT ${col} FROM users WHERE id = $1`, [userId]).catch(() => NaN)
  );
  // schema v4.8 se pehle column nahi hota — tab purana daily_target use karo
  const fallback = Number(await db.value('SELECT daily_target FROM users WHERE id = $1', [userId]));

  const done = Number(await db.value(
    `WITH touched AS (
       SELECT LOWER(f.username) AS uname FROM followups f
        WHERE f.created_by = $1 AND f.action_date = CURRENT_DATE
       UNION
       SELECT LOWER(k.username) FROM calls k
        WHERE k.caller_id = $1 AND k.called_at::date = CURRENT_DATE
     )
     SELECT COUNT(*)::int
       FROM touched t JOIN customers c ON LOWER(c.username) = t.uname
      WHERE CASE WHEN $2 = 'nodep'
                   THEN (c.status = 'no_deposit' AND c.deposit_claimed_at IS NULL)
                   ELSE NOT (c.status = 'no_deposit' AND c.deposit_claimed_at IS NULL) END`,
    [userId, scope]
  ).catch(() => 0) || 0);

  // 0 = koi limit nahi (admin ne jaan-boojh ke off kiya)
  const raw = Number.isFinite(target) ? target : fallback;
  const t = Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_TARGET;
  const unlimited = t === 0;
  return {
    scope,
    target: t,
    done,
    unlimited,
    remaining: unlimited ? Infinity : Math.max(0, t - done),
    pct: unlimited ? 0 : Math.min(100, Math.round((done / t) * 100)),
    complete: !unlimited && done >= t,
  };
}

/* --------------------------- my calls (caller) --------------------------- */

// Caller ki list = sirf WAHI customers jinka follow-up aaj ya pehle due hai.
// Jiska agla follow-up aage hai wo tab tak chhupa rehta hai.
function mineCte() {
  return `
    WITH mine AS (
      SELECT b.*,
             u.name AS caller_name,
             lf.action_type   AS last_remark,
             lf.action_date   AS last_remark_date,
             lf.follow_up_on  AS follow_up_on,
             lf.outcome       AS last_outcome,
             (SELECT COUNT(*)::int FROM calls k
               WHERE k.customer_id = b.id AND k.called_at::date = $2::date) AS calls_today
        FROM customer_board b
        LEFT JOIN users u ON u.id = b.assigned_to
        LEFT JOIN latest_followup lf ON lf.uname = LOWER(b.username)
       WHERE b.assigned_to = $1 AND b.do_not_contact = FALSE
         AND ${V.ownedVisibleSql('b', '$1')}
         AND ${C.callableSql('b')}
    )`;
}

router.get('/my', auth.requirePage('mycalls'), async (req, res, next) => {
  try {
    const me = req.session.user.id;
    const today = D.todayISO();
    const showAll = req.query.all === '1';
    const forceAll = req.query.full === '1'; // target poora hone par bhi poori list
    // Search: finds any of this caller's own customers by User ID or mobile,
    // in either tab and whether or not they are due today.
    const q = String(req.query.q || '').trim().slice(0, 60);
    const searching = q.length > 0;
    const qLike = `%${q.toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c)}%`;

    const waWaiting = await require('../lib/whatsapp-inbox').waitingFor(me);

    const base = mineCte();

    // Do alag queue — bina deposit (naye ID) aur deposit wale.
    // Pehle dono ek hi list me mila-jula aate the, isliye caller ko pata nahi
    // chalta tha kis line par naya lead hai aur kis par purana customer.
    const tCounts = await db.row(
      `${base}
       SELECT COUNT(*) FILTER (WHERE is_nodep)::int AS nodep,
              COUNT(*) FILTER (WHERE NOT is_nodep)::int AS dep,
              COUNT(*) FILTER (WHERE is_nodep
                                 AND (next_touch_on IS NULL OR next_touch_on <= $2::date))::int AS nodep_due,
              COUNT(*) FILTER (WHERE NOT is_nodep
                                 AND (next_touch_on IS NULL OR next_touch_on <= $2::date))::int AS dep_due
         FROM mine`,
      [me, today]
    );

    const tab = req.query.tab === 'nodep' ? 'nodep'
      : req.query.tab === 'dep' ? 'dep'
        : (tCounts.nodep_due > 0 ? 'nodep' : 'dep');

    // Target bhi usi tab ka
    const tgt = await targetInfo(me, tab);

    // Tab headers par dono ka progress dikhane ke liye
    const tRow = await db
      .row('SELECT nodep_target, dep_target, daily_target FROM users WHERE id = $1', [me])
      .catch(() => null);
    const targets = {
      nodep: tRow && Number.isFinite(Number(tRow.nodep_target))
        ? Number(tRow.nodep_target)
        : (tRow ? Number(tRow.daily_target) : 40),
      dep: tRow && Number.isFinite(Number(tRow.dep_target))
        ? Number(tRow.dep_target)
        : 35,
    };
    // Dono tab ka aaj ka kaam — tab headers par progress dikhane ke liye
    const doneRow = await db.row(
      `WITH touched AS (
         SELECT LOWER(f.username) AS uname FROM followups f
          WHERE f.created_by = $1 AND f.action_date = CURRENT_DATE
         UNION
         SELECT LOWER(k.username) FROM calls k
          WHERE k.caller_id = $1 AND k.called_at::date = CURRENT_DATE
       )
       SELECT COUNT(*) FILTER (WHERE (c.status = 'no_deposit' AND c.deposit_claimed_at IS NULL))::int AS nodep,
              COUNT(*) FILTER (WHERE NOT (c.status = 'no_deposit' AND c.deposit_claimed_at IS NULL))::int AS dep
         FROM touched t JOIN customers c ON LOWER(c.username) = t.uname`,
      [me]
    ).catch(() => null);
    const doneFor = { nodep: doneRow ? doneRow.nodep : 0, dep: doneRow ? doneRow.dep : 0 };

    // List sirf baaki target jitni — target poora ho to koi row nahi
    const limit = showAll || forceAll || searching || tgt.unlimited ? null : tgt.remaining;

    // The database cuts the list: first to today's target, then one page.
    const queueCount = Number(await db.value(
      `${base}
       SELECT COUNT(*)::int FROM mine
        WHERE ($3::boolean OR $5::boolean OR next_touch_on IS NULL OR next_touch_on <= $2::date)
          AND ($5::boolean OR CASE WHEN $4::text = 'nodep' THEN is_nodep ELSE NOT is_nodep END)
          AND (NOT $5::boolean OR LOWER(username) LIKE $6 OR mobile LIKE $6)`,
      [me, today, showAll, tab, searching, qLike]
    ));
    const shown = limit === null ? queueCount : Math.min(limit, queueCount);
    const pg = paginate(req, shown);

    const rows = await db.rows(
      `${base}
       SELECT *,
              (next_touch_on IS NOT NULL AND next_touch_on < $2::date) AS is_overdue,
              ($2::date - next_touch_on) AS days_late,
              (next_touch_on IS NULL) AS never_scheduled
         FROM mine
        WHERE ($3::boolean OR $7::boolean OR next_touch_on IS NULL OR next_touch_on <= $2::date)
          AND ($7::boolean OR CASE WHEN $4::text = 'nodep' THEN is_nodep ELSE NOT is_nodep END)
          AND (NOT $7::boolean OR LOWER(username) LIKE $8 OR mobile LIKE $8)
        ORDER BY
          -- 1. ID bana par deposit nahi — sabse pehle (yahi sabse garam lead hai)
          CASE WHEN cadence_tier = 'N'
                    AND (next_touch_on IS NULL OR next_touch_on <= $2::date)
               THEN 0 ELSE 1 END,
          -- 2. phir overdue
          CASE WHEN next_touch_on IS NOT NULL AND next_touch_on < $2::date THEN 0 ELSE 1 END,
          -- 3. phir VIP (tier A), normal, dormant — target kam pade to VIP squeeze na ho
          CASE cadence_tier WHEN 'N' THEN 0 WHEN 'A' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 ELSE 4 END,
          next_touch_on ASC NULLS FIRST,
          deposit_count DESC, days_inactive ASC, username ASC
        LIMIT $5 OFFSET $6`,
      [me, today, showAll, tab, Math.max(0, Math.min(pg.per, shown - pg.offset)), pg.offset, searching, qLike]
    );

    // Target ke hisaab se kaat do (baaki queue ka number batao)
    const visibleRows = rows;

    // Stats bhi sirf current tab ke — warna "Due today 10" dikhta tha jabki
    // list me 5 rows hoti thin. Ab counter aur list hamesha match karte hain.
    const stats = await db.row(
      `${base}
       SELECT
         COUNT(*) FILTER (WHERE next_touch_on IS NULL
                            OR next_touch_on = $2::date)::int   AS due,
         COUNT(*) FILTER (WHERE next_touch_on < $2::date)::int   AS overdue,
         COUNT(*) FILTER (WHERE next_touch_on > $2::date)::int   AS snoozed,
         COUNT(*) FILTER (WHERE priority = 'P1' AND (next_touch_on IS NULL OR next_touch_on <= $2::date))::int AS due_p1,
         COUNT(*) FILTER (WHERE cadence_tier = 'N' AND (next_touch_on IS NULL OR next_touch_on <= $2::date))::int AS due_n,
         COUNT(*) FILTER (WHERE cadence_tier = 'A' AND (next_touch_on IS NULL OR next_touch_on <= $2::date))::int AS due_a,
         COUNT(*) FILTER (WHERE cadence_tier = 'B' AND (next_touch_on IS NULL OR next_touch_on <= $2::date))::int AS due_b,
         COUNT(*) FILTER (WHERE cadence_tier = 'C' AND (next_touch_on IS NULL OR next_touch_on <= $2::date))::int AS due_c,
         COUNT(*)::int AS total
       FROM mine
      WHERE CASE WHEN $3::text = 'nodep' THEN is_nodep ELSE NOT is_nodep END`,
      [me, today, tab]
    );

    const doneToday = await db.row(
      `SELECT COUNT(*)::int AS remarks,
              COUNT(DISTINCT LOWER(username))::int AS customers
         FROM followups
        WHERE created_by = $1 AND action_date = $2::date`,
      [me, today]
    );

    const upcoming = await db.rows(
      `${base}
       SELECT username, next_touch_on, cadence_tier, last_remark, ($2::date - next_touch_on) AS in_days
         FROM mine
        WHERE next_touch_on > $2::date
          AND CASE WHEN $3::text = 'nodep' THEN is_nodep ELSE NOT is_nodep END
        ORDER BY next_touch_on ASC LIMIT 12`,
      [me, today, tab]
    );

    const { finOn, fin } = await money(req.session.user, visibleRows);
    res.locals.transferTarget = auth.can(req.session.user, 'customers.transfer') ? await require('../lib/transfer').target() : null;
    res.locals.transferLanguages = require('../lib/transfer').LANGUAGES;
    res.render('mycalls', {
      finOn, fin,
      waWaiting,
      title: 'My Calls',
      page: 'mycalls',
      rows: visibleRows.map((r) => ({ ...r, mobile_shown: C.maskMobile(r.mobile) })),
      target: tgt,
      tab,
      tabCounts: tCounts,
      targets, doneFor,
      queueCount,
      stats, doneToday, upcoming,
      hiddenCount: queueCount - shown,
      showAll, forceAll, today, pg, q,
      remarks: R.REMARKS,
      quickDates: R.QUICK_DATES,
      tiers: CAD.TIERS,
      labels: { VIP_LABEL: C.VIP_LABEL, PRIORITY_LABEL: C.PRIORITY_LABEL, STATUS_LABEL: C.STATUS_LABEL },
    });
  } catch (err) {
    next(err);
  }
});

/* --------------------------- follow-ups due (admin) --------------------------- */

// Kis caller ka kitna pending / overdue / aaj due
router.get('/due', auth.requirePage('due'), async (req, res, next) => {
  try {
    const today = D.todayISO();

    // Done ko tab ke hisaab se alag ginte hain — no-deposit calls aur
    // deposited calls dono ka apna target hai.
    const perCaller = await db.rows(
      `WITH touched AS (
         SELECT f.created_by AS caller_id, LOWER(f.username) AS uname
           FROM followups f
          WHERE f.action_date = CURRENT_DATE AND f.created_by IS NOT NULL
         UNION
         SELECT k.caller_id, LOWER(k.username)
           FROM calls k
          WHERE k.called_at::date = CURRENT_DATE AND k.caller_id IS NOT NULL
       ),
       done AS (
         SELECT t.caller_id,
                COUNT(DISTINCT t.uname) FILTER (WHERE c.status = 'no_deposit')::int AS nodep,
                COUNT(DISTINCT t.uname) FILTER (WHERE c.status <> 'no_deposit')::int AS dep,
                COUNT(DISTINCT t.uname)::int AS all_done
           FROM touched t
           JOIN customers c ON LOWER(c.username) = t.uname
          GROUP BY t.caller_id
       )
       SELECT u.id, u.name AS caller_name,
              u.nodep_target, u.dep_target, u.daily_target,
              COALESCE(d.nodep, 0)::int AS done_nodep,
              COALESCE(d.dep, 0)::int AS done_dep,
              COALESCE(d.all_done, 0)::int AS done_today,
              COUNT(*) FILTER (WHERE lf.follow_up_on IS NULL OR lf.follow_up_on = CURRENT_DATE)::int AS due,
              COUNT(*) FILTER (WHERE lf.follow_up_on IS NULL OR lf.follow_up_on <= CURRENT_DATE)::int AS pending,
              COUNT(*) FILTER (WHERE lf.follow_up_on < CURRENT_DATE)::int AS overdue,
              COUNT(*) FILTER (WHERE lf.follow_up_on > CURRENT_DATE)::int AS snoozed,
              COUNT(*) FILTER (WHERE b.status = 'no_deposit')::int AS nodep_total,
              COUNT(*)::int AS total
         FROM customer_board b
         JOIN users u ON u.id = b.assigned_to
         LEFT JOIN latest_followup lf ON lf.uname = LOWER(b.username)
         LEFT JOIN done d ON d.caller_id = u.id
        WHERE b.do_not_contact = FALSE AND ${C.callableSql('b')}
        GROUP BY u.id, u.name, u.nodep_target, u.dep_target, u.daily_target,
                 d.nodep, d.dep, d.all_done
        ORDER BY overdue DESC, due DESC`
    );

    const doneToday = await db.rows(
      `SELECT u.name AS caller_name, COUNT(*)::int AS remarks,
              COUNT(DISTINCT LOWER(f.username))::int AS customers
         FROM followups f JOIN users u ON u.id = f.created_by
        WHERE f.action_date = CURRENT_DATE
        GROUP BY u.name ORDER BY remarks DESC`
    );

    const overdueTotal = Number(await db.value(
      `SELECT COUNT(*)::int
         FROM customer_board b
         JOIN users u ON u.id = b.assigned_to
         JOIN latest_followup lf ON lf.uname = LOWER(b.username)
        WHERE b.do_not_contact = FALSE AND ${C.callableSql('b')} AND lf.follow_up_on < CURRENT_DATE`));
    const pg = paginate(req, overdueTotal);
    const overdueRows = await db.rows(
      `SELECT b.username, b.mobile, b.priority, b.deposit_count, b.vip_category,
              u.name AS caller_name, lf.action_type, lf.follow_up_on,
              (CURRENT_DATE - lf.follow_up_on)::int AS days_late
         FROM customer_board b
         JOIN users u ON u.id = b.assigned_to
         JOIN latest_followup lf ON lf.uname = LOWER(b.username)
        WHERE b.do_not_contact = FALSE AND ${C.callableSql('b')} AND lf.follow_up_on < CURRENT_DATE
        ORDER BY days_late DESC, b.deposit_count DESC, b.username
        LIMIT ${pg.per} OFFSET ${pg.offset}`
    );

    const totals = {
      overdue: perCaller.reduce((a, c) => a + c.overdue, 0),
      due: perCaller.reduce((a, c) => a + c.due, 0),
      pending: perCaller.reduce((a, c) => a + c.pending, 0),
      done: perCaller.reduce((a, c) => a + c.done_today, 0),
      done_nodep: perCaller.reduce((a, c) => a + c.done_nodep, 0),
      done_dep: perCaller.reduce((a, c) => a + c.done_dep, 0),
      target: perCaller.reduce((a, c) => a + Number(c.daily_target || 0), 0),
      target_nodep: perCaller.reduce((a, c) => a + Number(c.nodep_target || 0), 0),
      target_dep: perCaller.reduce((a, c) => a + Number(c.dep_target || 0), 0),
    };

    res.render('followups_due', {
      title: 'Follow-ups Due',
      page: 'due',
      perCaller, doneToday, overdueRows, pg, totals, today,
      labels: { VIP_LABEL: C.VIP_LABEL, PRIORITY_LABEL: C.PRIORITY_LABEL },
    });
  } catch (err) {
    next(err);
  }
});

/* --------------------------- remark save --------------------------- */

router.post('/remark', auth.requireLogin, async (req, res, next) => {
  try {
    const username = String(req.body.username || '').trim();
    const action = String(req.body.action_type || '').trim();
    const note = String(req.body.response || '').trim().slice(0, 2000);
    const date = D.isDate(req.body.action_date) ? req.body.action_date : D.todayISO();

    if (!username) throw new Error('Choose a customer.');
    if (!(await require('../lib/access').canTouch(req.session.user, username))) {
      throw new Error('That customer is not assigned to you.');
    }
    if (!R.ALL_ACTIONS.includes(action)) throw new Error('Choose a remark.');
    // "Fake" blacklists the customer, so it needs its own permission.
    if (R.DELETES.has(action) && !auth.can(req.session.user, 'remarks.fake_delete')) {
      return require('../lib/respond').fail(req, res, 403, {
        title: 'Access denied', heading: 'Access denied',
        message: 'Your role cannot use "Fake" — it puts the customer on the Blacklist. Ask the Super Admin.',
      });
    }

    const q = R.info(action);

    // Follow-up date: caller ne chuni ho → wahi; warna remark ka default gap
    let followUpOn = null;
    if (req.body.follow_up_on && D.isDate(req.body.follow_up_on)) {
      followUpOn = req.body.follow_up_on;
    } else if (req.body.follow_gap !== undefined && req.body.follow_gap !== '') {
      const gap = Number(req.body.follow_gap);
      followUpOn = D.addDays(date, Number.isFinite(gap) ? gap : q.days);
    } else {
      followUpOn = D.addDays(date, q.days);
    }

    // Do Not Contact / Deposited / Fake → koi follow-up nahi
    if (R.SUPPRESS.has(action) || R.MOVES_OUT.has(action) || R.DELETES.has(action)) followUpOn = null;

    const cust = await db.row(
      `SELECT id, username, status, assigned_to FROM customers WHERE LOWER(username) = LOWER($1)`,
      [username]
    );

    // ---- Fake: customer permanently delete ----
    // Remark pehle log hota hai (remark_events me), taaki admin ka roz ka
    // hisaab delete ke baad bhi rahe.
    if (R.DELETES.has(action)) {
      await db.query(
        `INSERT INTO remark_events (caller_id, username, action_type, action_date, note)
         VALUES ($1,$2,$3,$4,$5)`,
        [req.session.user.id, username, action, date, note]
      ).catch(() => null);

      // Nothing is deleted: the customer goes on the Blacklist, with their data.
      const done = await require('../lib/blacklist').mark(db, { username, userId: req.session.user.id, note });
      await auth.audit(req, 'remark_fake_blacklist', `${username} blacklisted (rows=${done})`);
      req.session.flash = {
        type: 'success',
        message: `${username} marked Fake and put on the Blacklist.`,
      };
      return res.redirect(req.get('referer') || '/calling/my');
    }

    // ---- Remark save ----
    await db.query(
      `INSERT INTO followups
         (username, action_type, action_date, response, next_action, follow_up_on, caller_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7)`,
      [username, action, date, note, q.next, followUpOn, req.session.user.id]
    );

    // Roz ke hisaab ke liye permanent log
    await db.query(
      `INSERT INTO remark_events (caller_id, username, action_type, action_date, note)
       VALUES ($1,$2,$3,$4,$5)`,
      [req.session.user.id, username, action, date, note]
    ).catch(() => null);

    if (R.SUPPRESS.has(action)) {
      await db.query('UPDATE customers SET do_not_contact = TRUE WHERE LOWER(username) = LOWER($1)', [username]);
    }

    // ---- Deposited: queue se nikal kar Deposited tab me ----
    if (R.MOVES_OUT.has(action)) {
      await db.query(
        `UPDATE customers
            SET deposit_claimed_at = NOW(),
                deposit_claimed_by = $2,
                next_touch_on = NULL,
                last_touched_at = $3::date
          WHERE LOWER(username) = LOWER($1)`,
        [username, req.session.user.id, date]
      );
      await auth.audit(req, 'remark_deposited', `${username} → Deposited`);
      req.session.flash = {
        type: 'success',
        message: `${username} marked Deposited — moved out of No deposit, same caller kept.`,
      };
      return res.redirect(req.get('referer') || '/calling/my');
    }

    // Cadence clock reset — remark save hote hi agla touch schedule ho jata hai
    const cad = await CAD.refreshOne(username).catch(() => null);

    await auth.audit(req, 'remark', `${username} → ${action} · fu=${followUpOn || 'none'} · tier=${cad ? cad.tier : '?'}`);
    const nextTouch = cad && cad.next;
    req.session.flash = {
      type: 'success',
      message: nextTouch
        ? `Remark saved — ${username}: ${action}. Next touch ${D.prettyDate(nextTouch)} (${D.relativeDays(nextTouch, date)}).`
        : `Remark saved — ${username}: ${action}. Removed from the cycle.`,
    };
    res.redirect(req.get('referer') || '/calling/my');
  } catch (err) {
    req.session.flash = { type: 'error', message: err.message };
    res.redirect(req.get('referer') || '/calling/my');
  }
});

module.exports = router;

