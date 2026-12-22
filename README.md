# immich-asset-move-picker

A small web app for moving photos from family members' private [Immich](https://immich.app)
accounts into 1 shared family account, without storing anything twice.

Pick photos in a member's timeline and click **Move to family**. Each photo is copied into the
family account (with the description, date, location and rating edited in Immich), the original is
archived in the member's account, and the 2 files are hard-linked so the photo takes no extra
space. **Give back** undoes it: the original returns to the member's timeline and the family
copy is deleted. Live photos and stacks move as a whole: the selection, the message after
**Move to family** and the move's history say how many files that is. A move is done once Immich
has made the family copy's thumbnail and preview; until then the picker shows it as processing
thumbnails. A big batch may wait hours for Immich's queue; a move fails only when Immich made no
move's thumbnails for 30 min (Retry checks again, nothing is moved twice).

**Move to family** asks which family album the photos go into: pick one of the family account's
albums (each with its cover, dates and photo count) or type a name to create a new one before
moving; a name the family already has (in any letter case) is that album. **Move without album**
skips it. A stack goes in by its primary photo and a live photo by its still, as Immich's own "Add
to album" does. An album deleted in Immich before a move gets to it doesn't stop the move; its
history says the photo wasn't added. The album last moved into is offered first next time.

**Near family album** filters a member's grid to the days of a family album (its first to last
photo day) plus a number of days before and after it (0 to 30 each, 2 by default, the last ones
used are remembered). 2 lines mark where the album's own days end and start; while the grid shows
the days around it, the line on the album's side stays at the edge of the screen. It combines with
the other filters; picking an album clears the day fields. While it is on, **Move to family**
offers that album first. Above a grid not filtered by an album, a note names the family album the member most
likely still has photos for: the one with the latest days that holds photos of theirs the family
doesn't have yet. **Show** filters the grid near it, **Skip** names the next one (skipped albums
are remembered per member in the browser).

When the grid is filtered by an album of the member's, the dialog also offers (checked by
default) to delete that album once all its photos are moved. Once no job is pending or running,
the album is deleted if everything in it is archived, hidden (a live photo's video) or in the
trash, whoever owns it and its photos; its sharing, shared links, comments and likes go with it,
and **Give back** doesn't bring it back. An album with a photo left on a timeline is kept, and
looked at again only while one of those photos has a failed move (after Retry). The history of
the move's last job says which it was.

Nothing is ever deleted that has no other copy, and every step can be resumed after a failure.
A failure that usually passes on its own (Immich not answering or restarting, a file moved by
Storage Template Migration meanwhile) is tried again after 1, 5 and 15 min (at once when Immich
comes back after being unreachable) before the job waits for **Retry**. While Immich can't be
reached the picker is read-only and its jobs are paused: once paused it checks every 10 s and goes
on by itself once Immich answers, or at once with **Check again**. The **Queue** page shows every
job with its photo, state and history: each step, wait, failure and retry. A photo whose exact
bytes the family account already has is not copied again, and its history says so.

The picker opens on the member last viewed in the browser; the 1st time, on the 1st member with
photos on the timeline.

It works from the keyboard: the photo grid is 1 Tab stop, the arrow keys move between photos and
day headers, Space selects (Shift+Space a range, Space on a day header the whole day), Enter
opens the photo, Esc clears the selection and Ctrl/Cmd+A selects every photo shown that can be
selected. "Skip to photos" is the 1st Tab stop. On the Queue page the job tiles of In progress
and of Done are 1 Tab stop each the same way; Enter or Space opens the job.

> Works only with **Immich v3.4.1 to v3.4.3, or v4.0.0 to v4.0.1**.
> It writes to Immich's database and library directly, so on any other version (or schema) it
> stays read-only until it has been tested and updated. Each release's notes repeat its range.

## Requirements
- **Immich v3.4.1 to v3.4.3, or v4.0.0 to v4.0.1**, with the library reachable as
  files.
- An **API key of the family account** with the permissions `asset.upload`, `asset.update`,
  `asset.delete`, `stack.create`, `user.read`, `album.create` and `albumAsset.create` (or `all`).
- A **Postgres role** in Immich's database with the grants in [`dev/picker-db.sql`](dev/picker-db.sql):
  read access, plus updating `asset.visibility` (archive/unarchive) and deleting an album (a
  member's, once all its photos are moved, with the audit rows Immich's triggers write for it).
  Nothing else is created in Immich's database.

  The upgrade guard checks the key's permissions and the role's grants: with any missing, the
  picker stays read-only. Since 1.0.0 both need the album ones: give the key `album.create` and
  `albumAsset.create`, and run `dev/picker-db.sql` again.
- The Immich **library mounted read-write as 1 mount** (hard links don't work across mounts), and
  Immich's thumbnails directory (read-only is enough). Immich's `upload/` may instead be on its
  own mount, e.g. a local disk so an upload never waits for a sleeping NAS: then set
  `PICKER_UPLOAD_DIR` (since 1.3.0; without it nothing changes) and have Immich's Storage
  Template on, so new files move on to `library/` on the share. A move then waits ("waiting for
  the library share") until Immich has moved all its files there, links them there, and fails
  only when no move's files got there for 24 h. Read-write, the picker links photos still in
  `upload/` early to save space; read-only is enough.
- An **OpenID Connect provider** (e.g. Authelia): the picker is its client and logs users in
  itself, no auth proxy needed. Register a confidential client with:
  - redirect URI `<PICKER_PUBLIC_URL>/oauth2/callback`;
  - scopes `openid profile email groups offline_access`, with `email` and `groups` available
    from UserInfo (`offline_access` not needed with `PICKER_SESSION_MODE=local`);
  - grant types `authorization_code` and `refresh_token`, PKCE `S256`, and
    `client_secret_basic` (`authorization_code` alone with `PICKER_SESSION_MODE=local`).

  Only members of `PICKER_OIDC_ALLOWED_GROUPS` get in. A session lasts as long as the user is
  active: it ends after `PICKER_SESSION_IDLE` without a request, and at the latest
  `PICKER_SESSION_MAX` (default 12 hours) after the login. What happens in between depends on
  `PICKER_SESSION_MODE`:
  - `oidc-refresh` (default): a login needs a refresh token. Every 5 minutes a refresh re-reads
    the user from the provider, so someone disabled or removed from the groups is out within 5
    minutes; if the provider stays unreachable for 30 minutes past that, the session ends too.
    Sign out revokes the refresh token. A session logged in under `local` ends on its next
    request.
  - `local`: the provider is asked only at the login. Someone disabled or removed from the groups
    keeps a session they already have until it goes idle or reaches `PICKER_SESSION_MAX`.

  To log everyone out at once (e.g. after removing someone), stop the picker, delete
  `PICKER_DATA_DIR/sessions.db` and start it again. Sign out (in the
  sidebar) ends the session; the provider's own session ends only if
  `PICKER_OIDC_LOGOUT_URL` sends the browser to its logout page, else the next visit logs
  straight back in. A login refused because the account may not use the picker says so and
  offers another account through the same logout page; without `PICKER_OIDC_LOGOUT_URL` it can
  only tell the user to sign out at the provider.

## Running
```sh
docker run -d --name immich-picker --network host \
  --env-file picker.env \
  -v /srv/immich-library:/library \
  -v /var/lib/immich/data/thumbs:/data/thumbs:ro \
  -v /var/lib/node_exporter:/metrics \
  -v /var/lib/picker:/var/lib/picker \
  ghcr.io/mlewando/immich-asset-move-picker:<version>
```
Then open `PICKER_PUBLIC_URL`. `GET /healthz` returns 200 when the database and Immich are
reachable. It needs no login session but HTTP basic auth (`PICKER_HEALTHZ_USER`/`_PASSWORD`),
because it names internal errors.

| Variable | Meaning |
|---|---|
| `IMMICH_API_URL` | e.g. `http://127.0.0.1:2283/api` |
| `IMMICH_FAMILY_API_KEY` | the family account's API key |
| `PGHOST` `PGPORT` `PGDATABASE` `PGUSER` `PGPASSWORD` | Immich's Postgres, as the picker's role |
| `PICKER_LIBRARY_MOUNT` | where the library is mounted, e.g. `/library` |
| `PICKER_LIBRARY_SUBDIRS` | library subdirectories, e.g. `upload,library,backups,encoded-video` (Immich's `/data/<subdir>/…` → `<mount>/<subdir>/…`) |
| `PICKER_UPLOAD_DIR` | optional: where Immich's `/data/upload` is mounted when it is not on the library share, e.g. `/upload` (`/data/upload/…` → `<dir>/…`); default under `PICKER_LIBRARY_MOUNT` |
| `PICKER_THUMBS_DIR` | Immich's thumbnails directory (default `/data/thumbs`) |
| `PICKER_DATA_DIR` | the app's own state: the SQLite job queue and login sessions; no backup needed |
| `PICKER_JOB_HISTORY_DAYS` | days a done job and its history stay on the Queue page, default `90`; `0` keeps them all |
| `PICKER_METRICS_DIR` | where to write `immich_picker.prom` |
| `PICKER_LISTEN` | default `127.0.0.1:2284` |
| `PICKER_PUBLIC_URL` | where browsers reach the picker, e.g. `https://picker.example.org` |
| `PICKER_OIDC_ISSUER` | the provider's issuer URL, e.g. `https://auth.example.org` |
| `PICKER_OIDC_CLIENT_ID` `PICKER_OIDC_CLIENT_SECRET` | the picker's client at the provider |
| `PICKER_OIDC_ALLOWED_GROUPS` | comma-separated; a user must be in at least 1 |
| `PICKER_SESSION_IDLE` | idle time that ends a session, default `30m` (`s`/`m`/`h`); a change applies to logins after it |
| `PICKER_SESSION_MAX` | maximum session age however active the user is, default `12h`; at least `PICKER_SESSION_IDLE`; a change applies to live sessions at once |
| `PICKER_SESSION_MODE` | `oidc-refresh` (default): re-check the user at the provider every 5 minutes with a refresh token; `local`: ask the provider only at the login (see the provider requirements above) |
| `PICKER_OIDC_LOGOUT_URL` | optional, https: where Sign out sends the browser next, the provider's logout page (Authelia: `https://auth.example.org/logout?rd=<encoded PICKER_PUBLIC_URL/signed-out>`); default the picker's own signed-out page |
| `PICKER_HEALTHZ_USER` `PICKER_HEALTHZ_PASSWORD` | basic auth for `/healthz`; required unless `PICKER_AUTH=off` |
| `PICKER_TLS_CERT` `PICKER_TLS_KEY` | PEM files: serve HTTPS (read on start; restart after renewal). Required when `PICKER_PUBLIC_URL` is https: the session cookie is then Secure and is set only on HTTPS requests |
| `PICKER_AUTH` | `off` disables the login (local development only; needs a loopback `PICKER_LISTEN`); `off-any-host` also allows other listen addresses (a dev container); default `oidc` |

After moving, run *Administration → Jobs → Storage Template Migration* in Immich so the family
copies are filed into their folders (the app reminds you).

## Metrics
`immich_picker.prom`, a node_exporter textfile, rewritten after every job and every 60 s:
`immich_picker_guard_ok`, `immich_picker_moves_failed`, `immich_picker_moves_pending`,
`immich_picker_oldest_pending_age_seconds`, `immich_picker_moves_waiting_for_share` (moves
waiting for Immich to move their files from a separate `upload/` to the library share),
`immich_picker_link_mismatch_total` (files not linked because they differ) and
`immich_picker_last_write_timestamp_seconds`.

## Development
Needs Node 24 and Docker. Everything runs against a throwaway local Immich (v4.0.1, the newest
supported) with test users (`anna`, `bob`, `family-photos`, password `password123`).
```sh
npm install
npm run dev:up      # start the local Immich: http://127.0.0.1:2283
npm run dev:seed    # users, photos, API key, DB role → dev/.env.local
npm run dev:app     # the app on http://127.0.0.1:2284
npm run check       # type-check
npm test            # unit tests
npm run test:int    # integration tests against the local Immich
npm run dev:reset   # wipe the local Immich
```
To try the page alone, `npm run dev:ui` serves it on http://127.0.0.1:2285 with made-up
members, photos and a queue with a job in every state, and no Docker
([`dev/ui.ts`](dev/ui.ts)). A stand-in worker walks new moves through their steps; some fail
once and retry, some are refused. http://127.0.0.1:2285/dev lists other scenarios (empty queue,
empty accounts, long queues, thumbnails Immich is still making, paused, read-only); each link
starts it afresh.
To test another Immich version (before adding it to the supported ones), start over with it
(Immich can't downgrade its database): `npm run dev:reset`, then `export IMMICH_VERSION=v4.0.2`,
`npm run dev:up`, `npm run dev:seed`, `npm run test:int`.
To test with `upload/` on its own mount, the same with `npm run dev:up:split` in place of
`npm run dev:up` ([`dev/compose.split-upload.yml`](dev/compose.split-upload.yml)).
`npm run dev:app` runs without a login. To try the real one, a local Authelia (the homelab's
version, the same picker client and group policy) runs next to Immich:
```sh
npm run dev:auth      # Authelia on https://auth.localhost:9091 (users curator, outsider)
npm run dev:app:auth  # the app on http://127.0.0.1:2284, login on
```
The browser warns once about Authelia's certificate (a local CA in `dev/.data/authelia/tls`).
`curator` gets in; `outsider` is not in `photos-curators`, so Authelia refuses it. For the
`local` session mode, use the client that grants no refresh token:
`PICKER_OIDC_CLIENT_ID=picker-local PICKER_SESSION_MODE=local npm run dev:app:auth`.
Node runs the TypeScript sources directly; the only build step is the page's CSS (Tailwind).

CI type-checks, runs the unit tests and builds the image on every push and pull request. To
release, run `npm version patch` (or `minor`/`major`: it bumps `package.json`, commits and tags
`vX.Y.Z`), then `git push origin main --follow-tags`. The tag publishes
`ghcr.io/mlewando/immich-asset-move-picker:X.Y.Z` and creates a GitHub Release whose notes list
the changes since the previous release and the image's digest.

**Code layout:** `src/immich/` is the only code that knows Immich (its API, database schema, file
layout and the upgrade guard) behind 1 interface, `src/immich/index.ts`. Supporting a new Immich
version means checking its changes against that folder, passing `npm run test:int` against it,
and adding it to `SUPPORTED_IMMICH_VERSIONS` in `src/immich/guard.ts` and to the range above. The rest: `src/queue.ts` (job queue),
`src/worker.ts` (move and give-back steps), `src/server.ts` (HTTP API), `src/auth.ts` (OIDC
login; sessions by `@fastify/session` with the SQLite store in `src/session-store.ts`, the
provider's tokens apart in `src/oidc-credentials.ts`), `public/` (the page,
Preact + htm).
