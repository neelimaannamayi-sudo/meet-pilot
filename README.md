# MeetSpace pilot: LiveKit vs Zoom call-quality test

A small web app that runs real video calls on **LiveKit Cloud** or the **Zoom Video SDK**, measures call quality automatically, asks every participant to rate the call, and shows a side-by-side results page.

- **Blind test mode:** the server picks LiveKit or Zoom at random for a room and hides it until people have rated, so ratings aren't biased.
- **Same room, same provider:** the first person to join a room code decides the provider; everyone who joins later follows.
- **Measured every 5 seconds:** delay (RTT), jitter, video and audio packet loss, frame rate, resolution, video freezes (LiveKit) and the SDK's own network-quality label.
- **No recording:** audio and video are never stored. The app stores names, browser type, network type, quality numbers and ratings in MySQL.

## What's in the folder

| Path | What it is |
| --- | --- |
| `app.js` | Node.js server (Express): issues join tokens, stores metrics and ratings, serves the app |
| `db.js`, `schema.sql` | MySQL connection and tables (created automatically on first start) |
| `public/` | The web app. `public/js/` is already built, so the server needs no build step |
| `private/results.html` | Results page, served only after login at `/results` |
| `src/` | Front-end source. Edit here, then run `npm run build` on your PC to refresh `public/js/` |
| `.env.example` | Every setting the app needs |

## 1. Get your keys

**LiveKit Cloud**
1. Sign up at cloud.livekit.io and create a project. Early-stage startups can also apply to LiveKit's startup programme.
2. Open **Settings → API keys** and create a key. Copy the **URL** (`wss://….livekit.cloud`), **API key** and **API secret**.

**Zoom Video SDK**
1. Sign up for a Video SDK account (zoom.us/pricing/developer). The pay-as-you-go plan includes free minutes each month.
2. In the Zoom App Marketplace, go to **Develop → Build App**, choose **Video SDK**, and copy the **SDK key** and **SDK secret**. Use the *Video SDK* credentials, not a Meeting SDK or OAuth app.

You can start with just one provider. Blind mode needs both.

## 2. Set up on GoDaddy (cPanel hosting with Node.js)

1. **Create the database:** cPanel → **MySQL Databases** → create a database (e.g. `pilot`) and a user, then **add the user to the database with ALL PRIVILEGES**. cPanel prefixes both names with your account name, e.g. `youruser_pilot`.
2. **Upload the code:** zip the project folder *without* `node_modules`. Upload it with **File Manager** and extract it to a folder **outside** `public_html`, for example `/home/youruser/meet-pilot`.
3. **Create the Node.js app:** cPanel → **Setup Node.js App** → **Create Application**:
   - Node.js version: **20** (18 or newer works)
   - Application mode: **Production**
   - Application root: `meet-pilot`
   - Application URL: a subdomain such as `meet.yourdomain.com`; create the subdomain first if needed
   - Application startup file: `app.js`
4. **Add environment variables:** on the same screen, add each setting from `.env.example` (DB_*, LIVEKIT_*, ZOOM_*, ADMIN_*). You can also create a `.env` file in the app folder instead.
5. Click **Run NPM Install**, then **Restart**.
6. **Turn on HTTPS:** browsers allow the camera and microphone only on `https://`. Check **SSL/TLS Status** (AutoSSL) shows a certificate for your subdomain.
7. Open `https://meet.yourdomain.com`. You should see the "Call quality test" page with the providers you configured.

If the page shows "Database setup failed" in the app's log (`stderr.log` in the app folder), recheck the DB_* values. If your database user can't create tables, import `schema.sql` in **phpMyAdmin**.

> If your GoDaddy plan has no **Setup Node.js App** (some Windows/Plesk or website-builder plans), Plesk's Node.js extension works the same way: document root `public`, startup file `app.js`. Otherwise you'd need a plan with Node.js, or a small VPS.

## 3. Run it on your own PC (optional)

```bash
npm install
copy .env.example .env      # Windows (use cp on Mac/Linux), then fill in the values
npm start                   # http://localhost:3000
```

`localhost` counts as secure, so camera access works without HTTPS. Change files in `src/`, then run `npm run build`.

## 4. Run the pilot (2 weeks)

1. **First check (5 minutes):** join the same room from two devices, once with LiveKit and once with Zoom. Confirm both people see and hear each other, then leave and rate. Then check `/results`.
2. **Use blind mode** for most test calls, so people rate without knowing the provider.
3. **Cover real conditions:** Indian 4G/5G mobile data, home and office Wi-Fi, low-end Android phones, laptops on Chrome, Edge and Safari, and calls of 2, 4 and 8+ people.
4. **Aim for at least 30 rated sessions per provider** before reading too much into the averages.
5. Open `https://meet.yourdomain.com/results` and log in with ADMIN_USER / ADMIN_PASSWORD.

### Reading the results

- **Ratings from blind rooms are the fairest comparison.** Network numbers come from each SDK's own reports (LiveKit from WebRTC browser statistics, Zoom from its SDK). They're useful for spotting problems but not perfectly like-for-like.
- **Video freezes** are reported by LiveKit only; Zoom's SDK doesn't expose them.
- **Time to join** includes loading the provider's SDK, which matters for real users too.

## Known limits of this pilot

- **Screen sharing:** available in LiveKit calls only. The pilot compares call quality, so Zoom sharing was left out.
- **Zoom on the web:** Zoom's web SDK can use extra browser features (SharedArrayBuffer) for better video handling. To allow this, set `ENABLE_ISOLATION=1` and restart. Then re-test both providers, because these security headers can block some third-party content.
- **Host role:** in Zoom rooms, the first person to join a new room becomes the session host.
- **Not production-ready:** there are no user accounts, and anyone with the link can join a test room. Keep the URL among testers.

## Privacy note for testers

The join page tells participants what is stored. Data stays in your MySQL database. Video and audio pass through LiveKit or Zoom during the call and are not recorded by this app. Delete test data after the pilot with:

```sql
DELETE FROM ratings; DELETE FROM metrics; DELETE FROM sessions; DELETE FROM rooms;
```

## API (for reference)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/config` | Which providers are configured |
| POST | `/api/join` | `{name, room, provider: livekit\|zoom\|blind}` → session id + join token |
| POST | `/api/sessions/:id/joined` | Time to join |
| POST | `/api/sessions/:id/metrics` | Batch of quality samples |
| POST | `/api/sessions/:id/end` | Call length |
| POST | `/api/sessions/:id/rating` | `{audio, video, overall, comment}` |
| GET | `/results`, `/results/data` | Results page and data (login required) |
