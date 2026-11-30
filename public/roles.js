// Roles screen: keeps the ticks consistent while editing. The server applies
// the same rule when saving (an action without its page is dropped).
(function () {
  var form = document.querySelector('[data-module]');
  if (!form) return;
  form = form.closest('form');
  var boxes = Array.prototype.slice.call(form.querySelectorAll('input[name="perm"]'));
  var byKey = {};
  boxes.forEach(function (b) { byKey[b.value] = b; });
  var list = function (b, name) { return (b.getAttribute(name) || '').split(' ').filter(Boolean); };

  // Ticking an action ticks what it needs.
  function tickNeeds(b) {
    list(b, 'data-needs').forEach(function (k) {
      var other = byKey[k];
      if (other && !other.checked) { other.checked = true; tickNeeds(other); }
    });
    var any = list(b, 'data-needs-any');
    if (any.length && !any.some(function (k) { return byKey[k] && byKey[k].checked; }) && byKey[any[0]]) {
      byKey[any[0]].checked = true;
    }
  }
  // Unticking something unticks the actions that depend on it.
  function dropOrphans() {
    var again = true;
    while (again) {
      again = false;
      boxes.forEach(function (b) {
        if (!b.checked) return;
        var needs = list(b, 'data-needs');
        var any = list(b, 'data-needs-any');
        if (needs.some(function (k) { return !byKey[k] || !byKey[k].checked; })
          || (any.length && !any.some(function (k) { return byKey[k] && byKey[k].checked; }))) {
          b.checked = false;
          again = true;
        }
      });
    }
  }
  function counts() {
    Array.prototype.forEach.call(form.querySelectorAll('[data-module]'), function (m) {
      var all = m.querySelectorAll('input[name="perm"]');
      var on = m.querySelectorAll('input[name="perm"]:checked');
      m.querySelector('[data-count]').textContent = all.length ? on.length + ' / ' + all.length : '';
    });
  }

  form.addEventListener('change', function (e) {
    var b = e.target;
    if (b.name !== 'perm') return;
    if (b.checked) tickNeeds(b); else dropOrphans();
    counts();
  });
  form.addEventListener('click', function (e) {
    var all = e.target.closest('[data-module-all]');
    var none = e.target.closest('[data-module-none]');
    if (!all && !none) return;
    var mine = (all || none).closest('[data-module]').querySelectorAll('input[name="perm"]');
    Array.prototype.forEach.call(mine, function (b) { b.checked = Boolean(all); });
    if (all) Array.prototype.forEach.call(mine, tickNeeds); else dropOrphans();
    counts();
  });
  counts();
})();
