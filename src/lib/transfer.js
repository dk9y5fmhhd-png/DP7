'use strict';

/* Transfer a customer to the language caller (Tamil / Telugu / Kannada…).

   Rules:
   - Any caller with the "Transfer" permission may send a customer THEY own.
     (Super Admin may send any customer.) There is no daily limit.
   - The customer leaves the sender's data at once and belongs to the language
     caller from that moment (customers.assigned_to).
   - The new caller sees the customer in the calling list from the NEXT day
     (customers.transfer_on = tomorrow, honoured by the cadence refresh).
   - Every transfer is written to customer_transfers: who sent, to whom, when,
     the language and an optional note. */

const db = require('../db');
const D = require('./dates');
const V = require('./vip-access');

const LANGUAGES = ['Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Other'];

/** The language caller: { id, name } or null when none is set. */
async function target() {
  const id = Number(await db.value(`SELECT value #>> '{}' FROM settings WHERE key = 'transfer_target_id'`));
  if (!id) return null;
  return db.row(
    `SELECT id, name FROM users WHERE id = $1 AND (role = 'super_admin' OR is_staff_role(role))`,
    [id]
  );
}

/**
 * @returns {{ok: true, username, toName, effectiveOn} | {ok: false, error: string}}
 */
async function transfer({ customerId, user, language, note }) {
  const to = await target();
  if (!to) return { ok: false, error: 'No language caller is set yet. Ask the Admin to choose one on the Transfers page.' };
  if (to.id === user.id) return { ok: false, error: 'This customer is already with the language caller.' };

  const today = D.todayISO();
  const effectiveOn = D.addDays(today, 1);
  const lang = LANGUAGES.includes(language) ? language : '';
  const text = String(note || '').trim().slice(0, 300);
  const seesAll = (user.perms || []).includes('customers.all');

  return db.tx(async (c) => {
    // Lock the row: two clicks, or two people, cannot move the same customer twice.
    const cust = (await c.query(
      `SELECT id, username, assigned_to, vip_category FROM customers
        WHERE id = $1 AND blacklisted_at IS NULL FOR UPDATE`, [Number(customerId) || 0])).rows[0];
    if (!cust) return { ok: false, error: 'Customer not found.' };
    if (cust.assigned_to === to.id) return { ok: false, error: 'This customer is already with the language caller.' };
    if (!seesAll && cust.assigned_to !== user.id) return { ok: false, error: 'You can only transfer your own customers.' };

    const ok = (await c.query(
      `SELECT ${V.assignableSql('x', '$2')} AS ok FROM customers x WHERE x.id = $1`, [cust.id, to.id])).rows[0];
    if (!ok || !ok.ok) return { ok: false, error: `${to.name} has no access to this VIP tier, so the customer was not moved.` };

    const from = cust.assigned_to
      ? (await c.query('SELECT id, name FROM users WHERE id = $1', [cust.assigned_to])).rows[0]
      : null;

    await c.query(
      'UPDATE customers SET assigned_to = $2, transfer_on = $3 WHERE id = $1',
      [cust.id, to.id, effectiveOn]
    );
    // The date to show in the list right now; cadence keeps it from moving back.
    await c.query('UPDATE customers SET next_touch_on = GREATEST(COALESCE(next_touch_on, $2::date), $2::date) WHERE id = $1 AND do_not_contact = FALSE',
      [cust.id, effectiveOn]);
    await c.query(
      `INSERT INTO customer_transfers
         (customer_id, username, from_user_id, to_user_id, from_name, to_name, language, note, transferred_on, effective_on)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [cust.id, cust.username, from ? from.id : user.id, to.id,
       from ? from.name : user.name, to.name, lang, text, today, effectiveOn]
    );
    return { ok: true, username: cust.username, toName: to.name, effectiveOn };
  });
}

module.exports = { transfer, target, LANGUAGES };
