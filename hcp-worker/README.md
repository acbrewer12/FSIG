# Housecall Pro bridge (`fsig-hcp`)

A small Cloudflare Worker that connects the crew app to Housecall Pro (HCP).
The HCP API key lives only here, as a Worker secret. It is never in the app's
code, which is public.

## What it syncs

| Direction | What |
|---|---|
| App → HCP | Every lead and saved job becomes (or is matched to) an HCP customer, matched by phone, then email. |
| App → HCP | Leads and jobs in **Scheduled** or **In Progress** get an HCP job, with the app's price as a line item. |
| App → HCP | **Invoice Ready** creates the HCP job with line items (stain, bleach, deck), or finds the one already linked. The admin reviews and sends the invoice in HCP. |
| App → HCP | Contact, address and start date changes made in the app. |
| HCP → App | Status, schedule, total, contact and address changes on linked jobs. |
| HCP → App | New HCP jobs (not made by the app) appear as pipeline cards. |
| App → HCP | **Deleting** a lead or job that has an HCP job: after the 15-second Undo window, the HCP job is taken off the schedule, gets a note, and the admin gets an alert to cancel it. HCP's API has no delete or cancel, so the last tap happens in HCP. The customer stays in HCP. |
| HCP → App | A job **canceled or deleted** in HCP removes its pipeline card, or marks a saved job Cancelled (kept with its photos). An Undo bar shows for 30 seconds. |

Rules: HCP wins for status, prices and the schedule it changed. The app keeps
crew-only details (maps, photos, checklists). Completed jobs are only sent to
HCP through Invoice Ready, so old finished work is never re-created there.

Sync runs every 3 minutes on whichever device has the app open (one device at
a time), and a few seconds after any job or lead is saved. Admin Settings has
**Sync Now**.

Every delete in the app asks first and shows an Undo bar at the bottom.

Not synced: deleting customers (HCP's API can't), HCP estimates and HCP leads. A customer edited in HCP
shows up in the app the next time one of their jobs changes.

## Setup (about 10 minutes)

1. **Housecall Pro API key.** In Housecall Pro (web): App Store → API →
   Generate API key. Copy it.
2. **Cloudflare token.** In the Cloudflare dashboard: profile icon → My Profile →
   API Tokens → Create Token → use the **Edit Cloudflare Workers** template →
   Continue → Create Token. Copy it. Also copy your **Account ID** (Workers &
   Pages page, right side).
3. **GitHub secrets.** In this repo: Settings → Secrets and variables → Actions
   → New repository secret. Add four:
   - `HCP_API_KEY`: the Housecall Pro key
   - `CLOUDFLARE_API_TOKEN`: the Cloudflare token
   - `CLOUDFLARE_ACCOUNT_ID`: the Account ID
   - `HCP_APP_PASSCODE`: any long passphrase you make up
4. **Deploy.** Actions → **Deploy Housecall Pro bridge** → Run workflow. When it
   finishes, open the run. The summary shows the bridge address
   (`https://fsig-hcp.<something>.workers.dev`).
5. **Connect the app.** Admin Settings → Housecall Pro: paste the address and
   the passcode → Save → Test Connection → Sync Now. Other devices pick the
   settings up automatically.

The first Sync Now matches or creates an HCP customer for every lead and job in
the app, and brings open HCP jobs into the pipeline.

## Code

- `src/index.js`: the Worker (`/health`, `/check`, `/push`, `/pull`, `/delete`)
- `test/worker.test.mjs`: tests against a fake HCP (`node hcp-worker/test/worker.test.mjs`)
- `.github/workflows/deploy-hcp-worker.yml`: deploys on changes to `hcp-worker/`
