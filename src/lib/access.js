'use strict';

// Who may act on a customer: Super Admin on anyone, everyone else only on the
// customers assigned to them (and, for VIP tiers, only with that tier's access).

const db = require('../db');

async function ownCustomer(user, username) {
  if (!user || !username) return null;
  // The account is read fresh, so a deleted user cannot act on an old session.
  const me = await db.row('SELECT id, role FROM users WHERE id = $1', [user.id]);
  if (!me) return null;
  const c = await db.row('SELECT * FROM customers WHERE LOWER(username) = LOWER($1)', [username]);
  if (!c) return null;
  // "See all customers" (the Super Admin always) — VIP tiers still need their own access.
  if (require('../auth').seesAll(user)) {
    const V = require('./vip-access');
    return V.canSee(await V.viewer(user), c) ? c : null;
  }
  if (c.assigned_to !== me.id) return null;
  // VIP tiers also need that tier's access on the account.
  const V = require('./vip-access');
  return V.canSee(await V.viewer(user), c) ? c : null;
}

// For remarks: a Super Admin may also note a username that is not in the
// customer master yet (older follow-up screens allow that).
async function canTouch(user, username) {
  const me = user && (await db.row('SELECT id, role FROM users WHERE id = $1', [user.id]));
  if (!me) return false;
  if (require('../auth').seesAll(user)) return true;
  return Boolean(await ownCustomer(user, username));
}

module.exports = { ownCustomer, canTouch };
