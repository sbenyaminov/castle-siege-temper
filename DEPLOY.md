# Deploy Castle Siege on Temper to Render

The repo builds itself on Render from the `Dockerfile`: it compiles `temper-serve` (vendored Temper, untouched) and
`temper-gateway`, adds SeaweedFS 4.53, and ships the bundle that was already admitted in development
(`deploy/admitted/`), so Render never needs Quint, the solvers, or Verus. At boot `docker-entrypoint.sh` starts
SeaweedFS, `temper-serve` (private, `127.0.0.1:18080`), loads the admitted bundle, and runs `temper-gateway` on
`0.0.0.0:$PORT` with all the Castle Siege flags.

## 1. Create a Render account
1. Go to https://dashboard.render.com/register and sign up (GitHub sign-in is easiest, since the repo is private).

## 2. Apply the $15 New Year credit (promo code GITPUSH2027)
1. In the Render Dashboard open **Billing** (workspace settings > Billing).
2. Find the promo / credit code field, enter `GITPUSH2027`, and apply it. Check that the $15 credit shows on the balance.
   (Render may ask for a card when adding credit or when a service needs a paid feature; the Free plan itself needs none.)

## 3. Connect the GitHub repo
1. **Account Settings > GitHub** (or during service creation) connect GitHub and grant Render access to
   `sbenyaminov/castle-siege-temper`.

## 4. Create the service
**Option A: Blueprint (recommended)**
1. Dashboard > **New > Blueprint**.
2. Pick `sbenyaminov/castle-siege-temper`, branch `main`. Render reads `render.yaml` (Docker web service, Free plan,
   health check `/apps/castle-siege/ui/`).
3. Click **Apply**.

**Option B: Docker Web Service by hand**
1. Dashboard > **New > Web Service** > select `sbenyaminov/castle-siege-temper`.
2. Language/Runtime: **Docker**. Dockerfile path `./Dockerfile`, context `.`.
3. Instance type: **Free**. Health Check Path: `/apps/castle-siege/ui/`.
4. Click **Create Web Service**. No environment variables are required (the container listens on Render's `$PORT`).

The first build compiles Rust from scratch and can take 10-20 minutes.

## 5. Play
Open `https://<your-service>.onrender.com/apps/castle-siege/ui/`.

## Notes
- **Free plan limits:** the service sleeps after ~15 minutes without traffic; the next visit takes up to a minute to wake.
  Its disk is ephemeral, so rooms, matches, and the leaderboard reset whenever the service restarts, redeploys, or wakes.
  Fine for a demo with friends. For persistent data use a paid instance with a Render disk mounted at `/data`.
- **Logs:** the service's **Logs** tab shows `bucket: SeaweedFS ready`, `node: temper-serve ready`,
  `app: castle-siege = ... (bundle deployed)`, and `gateway: listening ...`.
- **Updating the game:** push to `main`; Render redeploys automatically. If `spec.qnt` or `modules/` change, re-admit
  locally (`DEV_UNPINNED=1 tools/admit.sh apps/castle-siege-temper/spec.qnt .admit/castle`), copy `.admit/castle/bundle.txt`
  and `.admit/castle/store/` into `deploy/admitted/`, and commit.
