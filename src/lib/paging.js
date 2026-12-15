'use strict';

// Server-side paging helper: the page number comes from ?page=, the page size
// from ?per= (20, 50 or 100; 20 by default), the database does LIMIT/OFFSET,
// and views/partials/pager.ejs draws the links and the rows-per-page choice.

const PER_CHOICES = [20, 50, 100];
const PER_DEFAULT = 20;

// Accepts a request or any object with a .query.
function perOf(reqOrQuery) {
  const q = (reqOrQuery && reqOrQuery.query) || reqOrQuery || {};
  const n = parseInt(q.per, 10);
  return PER_CHOICES.includes(n) ? n : PER_DEFAULT;
}

function pageNo(req) {
  const n = parseInt((req.query || req).page, 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

// total = rows matching the filter; returns what the query and the pager need.
function paginate(req, total, per = perOf(req)) {
  const pages = Math.max(1, Math.ceil(total / per));
  const page = Math.min(pageNo(req), pages);
  return { page, pages, total, per, offset: (page - 1) * per, from: total ? (page - 1) * per + 1 : 0, to: Math.min(total, page * per) };
}

module.exports = { PER_CHOICES, PER_DEFAULT, perOf, pageNo, paginate };
