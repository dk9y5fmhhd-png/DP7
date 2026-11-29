'use strict';

/* Customer data cannot be downloaded or exported by anyone, Super Admin
   included. The export code is gone; this answers the old addresses with a
   clear message and records who tried. */

const auth = require('../auth');
const respond = require('./respond');

const PATHS = [
  '/reports/export',
  '/new-clients/export',
  '/assign/export',
  '/backup/export/deposits',
  '/backup/export/clients',
  '/backup/export/followups',
];

async function refuse(req, res) {
  if (!req.session.user) return res.redirect('/login');
  await auth.audit(req, 'export_blocked', req.originalUrl.slice(0, 200)).catch(() => null);
  return respond.fail(req, res, 403, {
    title: 'Access denied',
    heading: 'Export is turned off',
    message: 'Customer data cannot be downloaded or exported. This applies to every role.',
  });
}

module.exports = { PATHS, refuse };
