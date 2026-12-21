# Play a friend (online)

Friends-only games, correspondence style: make a game, send the 6-letter code, take turns whenever. Both phones rebuild the game from the same seed plus the list of actions, so they can never disagree about the board (a move that does not fit is rejected on the receiving side).

The feature stays **hidden** until `web/ChessFighter.Web/wwwroot/js/firebase-config.js` holds a Firebase web config.

## One-time setup (about 10 minutes, free plan)

1. console.firebase.google.com → **Add project** (name it anything; Google Analytics can be off).
2. **Build → Authentication → Get started → Sign-in method → Anonymous → Enable.**
3. **Build → Firestore Database → Create database** (production mode; pick a region near your players).
4. Firestore → **Rules** tab → paste the contents of `docs/firestore.rules` → **Publish**.
5. **Project settings (gear) → Your apps → Web (`</>`)** → register an app → copy the `firebaseConfig` block (apiKey, authDomain, projectId, appId). These are public identifiers, not secrets.
6. Authentication → **Settings → Authorized domains** → add `ptimleigh.github.io` (and `localhost` is already there). The Android app is served from `https://localhost`, which is allowed by default.
7. Send the config block to Claude (or paste it into `firebase-config.js` yourself) and push.

Never share a service-account key, and you do not need to enter billing details for any of this.

## Data model

- `games/{CODE}`: `host`, `guest`, `players[]`, `seed` (string), `hostWhite`, `rules` (version of the game rules, currently 1), `status` (`waiting` | `active` | `over`), `moves`, `lastBy`, `resigned`, `created`, `updated`.
- `games/{CODE}/moves/{n}`: `idx`, `k` (action kind), `f` (from), `t` (to), `a` (aux), `by`, `at`. The id is the position in the game; the rules only allow the next one, once.

Bump `RULES` in `online.js` and the number in `firestore.rules` whenever a rules change would make an old game replay differently.

## Still to come

- Push notification when a move is made while the app is closed (FCM + a small Cloud Function; needs the Blaze plan with a low budget alert).
- Rematch button, resend-last-move after a failed write, and removing finished games from the list.
- Play Console: update the **Data safety** form (anonymous user ID + gameplay data, collected, not shared, needed for app functionality) when this ships.
