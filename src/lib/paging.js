'use strict';

// Server-side paging helper: the page number comes from ?page=, the database
// does LIMIT/OFFSET, and views/partials/pager.ejs draws the links.

function pageNo(req) {
  const n = parseInt(req.query.page, 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

// total = rows matching the filter; returns what the query and the pager need.
function paginate(req, total, per) {
  const pages = Math.max(1, Math.ceil(total / per));
  const page = Math.min(pageNo(req), pages);
  return { page, pages, total, per, offset: (page - 1) * per, from: total ? (page - 1) * per + 1 : 0, to: Math.min(total, page * per) };
}

module.exports = { pageNo, paginate };
