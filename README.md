# Porchlight

A shared care app for anyone helping someone else with appointments, medicines and daily life.
Caregivers get a full dashboard; the person cared for gets a large, simple view.

**Privacy model:** care details are encrypted on each person's device before they're saved.
The server (a Cloudflare Worker) stores who belongs to which care circle and encrypted blobs it can't read.

## What's here (phase 1: foundation)

| Path | What it is |
| --- | --- |
| `src/worker.js` | The API: sign-in (Apple, Google, email link), sessions, circles, encrypted saves, invites, roles, account deletion |
| `schema.sql` | Database tables (Cloudflare D1) |
| `public/js/vault.js` | On-device encryption: circle keys, invite links, recovery codes, key storage |
| `public/js/api.js` | Client that keeps a circle's decrypted data in sync and merges simultaneous edits |
| `public/index.html` | The clickable prototype (not wired to the API yet) |
| `scripts/e2e.mjs` | End-to-end checks against a local server |

## How the encryption works

- Each care circle (one per person cared for) has a random 256-bit key. Data is encrypted with AES-GCM before upload, bound to the circle's id.
- **Invites** are links like `https://app/join#INVITE_ID.SECRET`. Browsers never send the part after `#` to a server. The server keeps the circle key wrapped with that secret, so it can hand the wrapped key to whoever opens the link, but it can't unwrap it.
- **Recovery code**: the circle key written out (`K7QM-2XTA-...`) with a typo check, for the owner to keep somewhere safe.
- **Keys on a device** live in the browser's IndexedDB. A new device gets the key from a fresh invite link or the recovery code.
- **Simultaneous edits**: every save names the version it started from. If someone else saved first, the server returns 409 with their version, and the app re-applies the change on top of it.

## Run it locally

```bash
npm install
cp .dev.vars.example .dev.vars   # local-only secrets
npm run db:local                 # create the local database
npm run dev                      # http://127.0.0.1:8787
npm test                         # in a second terminal
```

Local dev allows `POST /api/auth/dev {"name": "Sarah"}` so you can test without real sign-in. It is off unless `ALLOW_DEV_LOGIN=true`.

## Deploy to Cloudflare

1. `npx wrangler login`
2. `npx wrangler d1 create porchlight` and paste the `database_id` into `wrangler.toml`
3. `npm run db:remote`
4. `npx wrangler secret put SESSION_SECRET` (paste 32+ random characters, e.g. from `openssl rand -base64 48`)
5. Set `GOOGLE_CLIENT_IDS` and `APPLE_CLIENT_IDS` in `wrangler.toml` (see below)
6. `npm run deploy`, then attach your domain in the Cloudflare dashboard

### Google sign-in
Google Cloud console → APIs & Services → Credentials → OAuth client ID (Web application). Add your domain as an authorised JavaScript origin. Put the client ID in `GOOGLE_CLIENT_IDS`. The front end uses Google Identity Services and posts the ID token to `/api/auth/google`.

### Apple sign-in
Apple Developer account → Identifiers → a Services ID for the web, with Sign in with Apple enabled, your domain, and return URL `https://YOUR_DOMAIN/signin`. Put the Services ID in `APPLE_CLIENT_IDS` (add the iOS bundle ID later). The front end posts Apple's `id_token` (and the name, which Apple only shares the first time) to `/api/auth/apple`.

## API

| Method | Path | Who |
| --- | --- | --- |
| POST | `/api/auth/google` `{idToken}` · `/api/auth/apple` `{idToken, name?}` | anyone |
| POST | `/api/auth/email/start` `{email}` · `/api/auth/email/verify` `{token}` | anyone (sending the email comes in phase 2) |
| GET / PATCH / DELETE | `/api/me` | signed in |
| POST | `/api/circles` | signed in, becomes owner |
| GET | `/api/circles/:id[?since=version]` | members |
| PUT | `/api/circles/:id/data` `{baseVersion, iv, ciphertext}` | owner, caregiver, aide, recipient |
| PATCH / DELETE | `/api/circles/:id/members/:userId` | owner (or yourself, to leave) |
| GET / POST | `/api/circles/:id/invites` | owner, caregiver |
| POST | `/api/invites/:id/accept` | signed in |

Roles: `owner`, `caregiver`, `aide`, `viewer`, `recipient`.

## Google Calendar sync (planned, phase 2)

Families with a shared wall display (Skylight and similar) or who live in Google Calendar can connect one Google Calendar per care circle. A caregiver's device writes appointments and events straight to that calendar with the Google Calendar API, so the data goes from the device to Google and never through this server. Skylight's two-way Google sync then puts them on the wall, and events added there can flow back into Porchlight.

- Connecting a calendar is separate from how someone signs in: an Apple or email user can still connect a Google Calendar.
- Turned on per circle, with a choice of detail (full, titles only, or just "Appointment"); medicines stay off the calendar unless switched on.
- Needs Google's review for calendar access before public launch.

## Known gaps (next up)

- **Removing someone doesn't revoke what they already downloaded.** Proper revocation means rotating the circle key and giving it to each remaining member, which needs a key pair per person. Planned next.
- **Role limits inside the data** (e.g. an aide can check off doses but not read insurance details) are enforced by the app, not the server, because the server can't read the data. Splitting the data into separately keyed sections fixes that later.
- Email sign-in links aren't emailed yet (phase 2).
- Rate limiting on sign-in endpoints before public launch.
