/* Turn on FCM push for this browser / phone.
   Loads Firebase only when the person presses the button. */
(function () {
  var btn = document.getElementById('pushOn');
  var msg = document.getElementById('pushMsg');
  if (!btn) return;
  var csrf = (document.querySelector('input[name="csrf_token"]') || {}).value || '';
  var V = '10.12.5';

  function load(src) {
    return new Promise(function (ok, fail) {
      var s = document.createElement('script');
      s.src = src; s.onload = ok; s.onerror = fail;
      document.head.appendChild(s);
    });
  }
  function say(text, bad) { msg.textContent = text; msg.style.color = bad ? 'var(--danger)' : 'var(--success)'; }

  btn.addEventListener('click', function () {
    if (!('serviceWorker' in navigator) || !('Notification' in window)) return say(btn.dataset.fail, true);
    btn.disabled = true;
    var cfg;
    fetch('/notifications/push-config.json', { headers: { accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (c) {
        cfg = c;
        if (!cfg.enabled) throw new Error('off');
        return Notification.requestPermission();
      })
      .then(function (perm) {
        if (perm !== 'granted') { var e = new Error('denied'); e.denied = true; throw e; }
        return Promise.all([
          load('https://www.gstatic.com/firebasejs/' + V + '/firebase-app-compat.js')
            .then(function () { return load('https://www.gstatic.com/firebasejs/' + V + '/firebase-messaging-compat.js'); }),
          navigator.serviceWorker.register('/firebase-messaging-sw.js', { scope: '/' }),
        ]);
      })
      .then(function (out) {
        if (!firebase.apps.length) firebase.initializeApp(cfg.firebaseConfig);
        return firebase.messaging().getToken({ vapidKey: cfg.vapidKey, serviceWorkerRegistration: out[1] });
      })
      .then(function (token) {
        if (!token) throw new Error('no token');
        return fetch('/notifications/token', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
          body: JSON.stringify({ token: token }),
        });
      })
      .then(function (r) {
        if (!r.ok) throw new Error('save');
        say(btn.dataset.ok, false);
      })
      .catch(function (e) {
        btn.disabled = false;
        say(e && e.denied ? btn.dataset.denied : btn.dataset.fail, true);
      });
  });
})();
