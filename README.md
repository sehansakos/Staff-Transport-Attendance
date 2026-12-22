# Staff Transport QR Attendance

Employees show a QR card when they get on the bus. The conductor's phone scans it, and the scan goes into a Google Sheet. That Sheet gives you a live dashboard, a daily summary, a daily email report and a monthly report.

## Folder contents

```
apps-script/
  Code.gs            Backend: API, database setup, reports, triggers
  appsscript.json    Apps Script manifest (time zone Asia/Colombo)
web/                 Static scanner app (PWA) – host on Vercel / Netlify / GitHub Pages
  index.html         Scanner app (conductor's phone)
  app.js             Scanning, offline queue, sync
  styles.css
  config.js          <-- put your Apps Script Web App URL here
  cards.html         Admin page to print QR ID cards (10 per A4)
  sw.js, manifest.json, icons/   Offline + "Add to Home screen"
  vendor/            html5-qrcode (camera scanning), qrcode-generator (cards)
```

## Quick start

1. Create a new Google Sheet. Open **Extensions → Apps Script**, paste `Code.gs`, and save.
2. Run `setupSheets` once and approve the permissions. Then reload the Sheet and use the **🚌 Transport** menu.
3. Fill in the **Buses** sheet (BusID, number plate, DevicePIN) and the **Employees** sheet. Then run **Transport → Generate missing QR tokens**.
4. **Deploy → New deployment → Web app**. Set Execute as **Me** and access to **Anyone**. Copy the `/exec` URL.
5. Paste that URL into `web/config.js` as `API_URL`.
6. Deploy the `web/` folder to Vercel (or any HTTPS static host). The camera only works over HTTPS.
7. Open `https://your-site/cards.html`, enter the **AdminKey** from Settings, then print and laminate the cards.
8. On each bus phone, open `https://your-site/`, log in with the BusID and PIN, and use **Add to Home screen**.
9. Add report emails in **Settings → ReportEmails**. Then run **Transport → Install daily automatic report**.

After any change to `Code.gs`, go to **Deploy → Manage deployments → Edit → Version: New version**. The `/exec` URL stays the same.

See the full implementation guide for the equipment list, rollout plan and troubleshooting.
