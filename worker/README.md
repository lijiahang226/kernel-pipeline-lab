# Optional GitHub reader

The default build reads public repositories directly from GitHub. For a shared HTTPS site the reader can use a dedicated [GitHub OAuth app](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#primary-rate-limit-for-oauth-apps) to request public data. Visitors need no account. This service has no user login, callback handler or private repository support.

## Deploy

1. Use a Workers Free account with a free `workers.dev` subdomain. Check [Cloudflare's limits](https://developers.cloudflare.com/workers/platform/limits/) before deploying. If capacity runs out, use local files. This setup needs no domain purchase, paid add-ons, KV or database.
2. Set `SITE_ORIGIN` in `worker/wrangler.toml` to the HTTPS origin hosting the viewer. Set unique rate limiter namespace IDs if other Workers share the account. Run `node --test tests/reader.test.mjs` and `wrangler deploy --dry-run --config worker/wrangler.toml` from the repository root.
3. Sign in with Wrangler and run `wrangler deploy --config worker/wrangler.toml`. On first deploy the service returns HTTP 503 until both secrets exist.
4. In the Worker's **Settings → Variables and Secrets**, add `GH_CLIENT_ID` and `GH_CLIENT_SECRET` as **Secret** values for the dedicated app. Deploy the settings. Keep both values out of source control, Pages, browser storage and build logs. When rotating credentials, verify the new secret before revoking the old one.
5. Check a public commit and a pinned Python file from the configured origin. Confirm the response shows the application quota. Set the GitHub Actions repository **variable** `KERNELTEMPO_WORKER_ORIGIN` to the Worker's public HTTPS origin, without a trailing slash. Run the Pages workflow. The same environment variable applies to local builds. To roll back, remove the variable and rebuild Pages.

## Limits and data flow

Only GET requests for PR metadata, commit changes, two-commit comparisons and pinned Python files are supported. The Worker constructs its own GitHub URL and headers, rejects redirects and filters responses. The origin check limits browser access. It cannot identify users. Short-term limits apply per network address and per Cloudflare location. The application quota is shared across the site.

Cloudflare handles the repository name, commit, path, public response and requester network address. The Worker has no application logging. Only change lists at fixed commits explicitly marked public and cacheable by GitHub can enter the edge cache, for at most five minutes. Neither PR tips nor source file responses are stored in this cache. The viewer keeps recent reads in memory until the page is closed or reloaded. Local analysis and exported offline reports do not contact the Worker.
