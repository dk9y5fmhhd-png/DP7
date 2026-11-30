// Roles screen: role picker, module tabs, and ticks that stay consistent while
// editing. The server applies the same rule when saving.
(function () {
  var picker = document.getElementById('rolePick');
  var form = document.getElementById('roleForm');
  var dirty = false;
  if (picker) {
    var shown = picker.value;
    picker.addEventListener('change', function () {
      if (dirty && !window.confirm(picker.getAttribute('data-leave') || 'Leave without saving your changes?')) {
        picker.value = shown;
        return;
      }
      dirty = false;
      picker.form.submit();
    });
  }
  if (!form) return;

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
  var panels = Array.prototype.slice.call(form.querySelectorAll('[data-module]'));
  var tabs = Array.prototype.slice.call(form.querySelectorAll('[data-tab]'));
  function counts() {
    panels.forEach(function (m) {
      var all = m.querySelectorAll('input[name="perm"]');
      var on = m.querySelectorAll('input[name="perm"]:checked');
      form.querySelector('[data-count-for="' + m.getAttribute('data-module') + '"]').textContent = on.length + '/' + all.length;
    });
  }
  // One module at a time; all stay in the form, so Save keeps every tab.
  function show(key) {
    if (!panels.some(function (m) { return m.getAttribute('data-module') === key; })) key = panels[0].getAttribute('data-module');
    panels.forEach(function (m) { m.hidden = m.getAttribute('data-module') !== key; });
    tabs.forEach(function (t) {
      var on = t.getAttribute('data-tab') === key;
      t.classList.toggle('on', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    try { window.sessionStorage.setItem('roleTab', key); } catch (e) { /* private mode */ }
  }
  tabs.forEach(function (t) { t.addEventListener('click', function () { show(t.getAttribute('data-tab')); }); });
  var remembered = '';
  try { remembered = window.sessionStorage.getItem('roleTab') || ''; } catch (e) { /* private mode */ }
  show(remembered);

  function changed() {
    dirty = true;
    var note = document.querySelector('[data-unsaved]');
    if (note) note.hidden = false;
  }
  form.addEventListener('input', changed);

  form.addEventListener('change', function (e) {
    var b = e.target;
    changed();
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
    changed();
    counts();
  });
  counts();
})();
