# DP7 on the VPS: settings file

One file, outside the code: `/root/dp7-app.env` (root only, mode 600). Each release links it in as `.env`.
Never commit it. Copy the values from Railway (Variables), then change only the ones marked CHANGE.

| Variable | Value on the VPS |
|---|---|
| DATABASE_URL | `postgresql://dp7:<password>@127.0.0.1:5432/dp7_prod` (CHANGE: local database) |
| PORT | `5019` (CHANGE) |
| HOST | `127.0.0.1` (CHANGE: new, keeps the port off the internet) |
| NODE_ENV | `production` |
| APP_TZ | `Asia/Kolkata` |
| SESSION_SECRET | keep the Railway value (users stay logged in) or a new 32+ char one |
| CREDENTIALS_ENCRYPTION_KEY | **the SAME as Railway**. Different = every saved TeleCMI / WhatsApp secret becomes unreadable |
| APP_PUBLIC_URL | `https://retention.dailyplay7.in` (CHANGE) |
| WA_INTERNAL_TOKEN | same as Railway |
| WA_SERVICE_URL | `http://127.0.0.1:5021` (CHANGE) |
| WA_PORT | `5021` (CHANGE) |
| WA_BIND_HOST | `127.0.0.1` |
| WA_CLOUD_API_KEY, WA_CLOUD_PHONE_NUMBER_ID, WA_CLOUD_WABA_ID, WA_CLOUD_WEBHOOK_SECRET | same as Railway |
| SERVER_PUBLIC_IP | `31.97.235.134` (CHANGE: shown on Settings -> Calling for TeleCMI whitelisting) |

After the move, give the vendors the new webhook address:
`https://retention.dailyplay7.in/wa-cloud/webhook/<WA_CLOUD_WEBHOOK_SECRET>` and the TeleCMI webhook from Settings -> Calling.
