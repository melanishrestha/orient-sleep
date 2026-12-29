# Orient Sleep · Orion Funnel

A private demo of a free six-question quiz on an Orion-inspired storefront. The first answer chooses one of four second questions. Everyone sees a short non-diagnostic result before the email gate. The checkout simulates one $25 sleep report at $19, $21 or $23. It cannot collect money, create store accounts or ship anything.

This is an independent concept for Orion Sleep. Use only fictional answers and a tester-controlled inbox. Artwork and typefaces belong to their owners. The public repository excludes the original media and the full offline reference. Use the demo with permission.

## Run locally

Use Node 24+, Python 3 and curl. The app has no third-party JavaScript runtime dependencies.

```sh
python3 tools/media.py
npm run dev
```

Open http://127.0.0.1:4173 and choose **Take the quiz**. The media setup retrieves only the original storefront's static resources. An offline checkout can instead supply those six approved files under public/media. Never import the merchant's checkout, tracking tags or cookies. The local server binds to loopback, stores records in memory and never sends mail. Its test report key defaults to `local-demo-only` and is overrideable using the TEAM_KEY environment variable. The hosted site never uses this default.

```sh
npm test
npm run test:bulk
```

The bulk suite runs 1,200 new test claimants and 100 repeat journeys in SQLite, including duplicate-order races, through the same handler. These are correctness tests, not live capacity estimates. No load tests run against Orion, Cloudflare or Resend. Provider errors, one-click opt-out, retry idempotency, retention, branches and all 4,096 possible answer paths are covered.

## Try the demo

- Open a private invitation. The site uses a secure 24-hour access cookie. Keep invitation links out of public posts. Append `?utm_source=instagram&utm_medium=paid&utm_campaign=cool-nights&utm_content=reel-04` to exercise ad attribution. Append `&quiz=1` to open the quiz directly.
- No activity log starts before tester consent. No payment information, typed text, pointer coordinates, external ad pixels or raw IP addresses are stored in D1. The email field is stored as contact data only when the tester requests their code.
- View **Team insights** for a deterministic sample of 3,600 fictional sessions. Select **Test visits**, enter the separate team key and open **Visitor history** for recorded tests. The private user interface keeps this key in memory only. Lock the report before sharing your screen.
- Select **Start a new demo** on the offer or receipt to test another visit. Repeating an email preserves its offer and redemption state for the life of the cohort. Consent covers at most 30 days from the earliest linked visit. Expired records are hidden, then cleaned up hourly. The code cannot survive deletion.

## Measurement

At the first normalized email claim, randomly assign half to a fixed personalized policy and half to a separate uniform draw of $2, $4 or $6 off. In the personalized arm price concerns receive $6, comparing or researching receives $4, and remaining claimants receive $2. Sleep symptoms never change pricing. Issuance and redemption are constrained by database uniqueness. The coordinator links later orders to first assignment for cohort analysis.

The primary comparison is first-offer conversion within seven days for people ready this week vs those comparing or researching. Use the randomized arm and give each price equal weight. Hide the primary estimate until each group has at least 10 observations at each price. This visibility rule does not guarantee enough statistical power. Inspect the confidence interval. Other answer breakdowns are exploratory. A response is predictive, not causal. Compare the two policies as assigned on sales and post-discount revenue per claimant. Test-mode purchases show workflow behavior only. The design has no full-price or no-quiz control and does not measure true revenue lift.

The design adapts Cosene's source, campaign, creative, checkout and deduplicated order concepts. No private Cosene code, data, credentials or services are dependencies. UTM tags attach to each first-party visit. The event log separates clicks from confirmed orders. Optional client observations are best-effort and capped at 300 per visit. Server answer, offer, redemption and reminder events are independent. A 30-minute idle window distinguishes question abandonment from in-progress visits.

## Cloudflare and email

- The module entry point is src/index.js. Run `npm run build` to generate its assets module. Apply migrations/0001.sql and migrations/0002.sql to a new D1 database, once in order. Set binding DB. Only use a dedicated demo database.
- Configure the Worker with independent high-entropy INVITE and TEAM_KEY secrets. Set PUBLIC_ORIGIN to the canonical HTTPS origin. Use the /visit/ path followed by the invitation for private preview. Session cookies require HTTPS. Two Cloudflare rate limit bindings REQUESTS and CLAIMS are defined in tools/publish.mjs. Enable the hourly cron at minute 13.
- Set RESEND_API_KEY as a sending-only secret scoped to a verified domain. Set MAIL_FROM as a secret with the full verified sender once DNS checks pass. With either absent, the demo displays a local email preview. There is no fallback to a different domain. Do not reuse production credentials. Do not put secrets in Git.
- The Worker sends HTML and plain text, limits resends per inbox, retries transient failures with the same idempotency key and sends at most one requested reminder after 48 hours. The reminder checks for opt-in, purchase and unsubscribe and includes one-click unsubscribe headers. A successful Resend API response means accepted for processing. Delivery, bounce and complaint webhooks are not connected. Monitor the Resend dashboard. Use only provider-controlled delivery test addresses for automation. Do not use real customer records.
- To update the existing dedicated Worker, configure CF_ACCOUNT_ID, CF_API_TOKEN, WORKER_NAME, D1_ID and PUBLIC_ORIGIN in a private terminal environment. Run `node tools/publish.mjs` after tests. This tool preserves existing Worker secrets. Never set LOCAL in production.
- The system checkout is disabled. The advisor, activation and hardware stages are examples only. High-volume production use still needs independent team accounts, per-user authorization, a verified order/refund feed, reporting pagination, retention review, provider event handling and a properly sized experiment. The lead list is an explicit heuristic and the written sleep results use rules. No model receives personal answers.
