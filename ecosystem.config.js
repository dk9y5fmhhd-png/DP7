// PM2 config for DP7 on the shared VPS. Runs from the "current" release (a symlink the deploy swaps).
//
// PORTS: 5019 (web app) and 5021 (WhatsApp Web service, localhost only) are reserved for DP7.
// Other apps own 5012-5018, 5020 and more. Never use them.
// Only ever manage processes named `dp7-*` (never `pm2 restart all`).
// Settings (database, secrets) are in /root/dp7-app.env, linked into each release as .env.
const CURRENT = process.env.DP7_CURRENT || '/root/dp7-current';
module.exports = {
  apps: [
    {
      name: 'dp7-web',
      cwd: CURRENT,
      script: 'src/server.js',
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '700M',
      kill_timeout: 8000,
      time: true,
      env: { NODE_ENV: 'production', PORT: '5019', HOST: '127.0.0.1' },
    },
    {
      name: 'dp7-wa',
      cwd: CURRENT,
      script: 'src/wa/server.js',
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '700M',
      kill_timeout: 8000,
      time: true,
      env: { NODE_ENV: 'production', WA_PORT: '5021', WA_BIND_HOST: '127.0.0.1' },
    },
  ],
};
