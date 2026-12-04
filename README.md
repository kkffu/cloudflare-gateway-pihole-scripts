# Cloudflare Gateway Pi-hole Scripts (CGPS)

![Cloudflare Gateway Analytics screenshot showing a thousand blocked DNS requests](.github/images/gateway_analytics.png)

Cloudflare Gateway allows you to create custom rules to filter HTTP, DNS, and network traffic based on your firewall policies. This is a collection of scripts that can be used to get a similar experience as if you were using Pi-hole, but with Cloudflare Gateway - so no servers to maintain or need to buy a Raspberry Pi!

## About the individual scripts

- `cf_list_delete.js` - Deletes all lists created by CGPS from Cloudflare Gateway. This is useful for subsequent runs.
- `cf_list_create.js` - Takes a blocklist.txt file containing domains and creates lists in Cloudflare Gateway
- `cf_gateway_rule_create.js` - Creates a Cloudflare Gateway rule to block all traffic if it matches the lists created by CGPS.
- `cf_gateway_rule_delete.js` - Deletes the Cloudflare Gateway rule created by CGPS. Useful for subsequent runs.
- `download_lists.js` - Initiates blocklist and whitelist download.

## Features

- Support for basic hosts files
- Full support for domain lists
- Automatically cleans up filter lists: removes duplicates, invalid domains, comments and more
- Works **fully unattended**
- **Allowlist support**, allowing you to prevent false positives and breakage by forcing trusted domains to always be unblocked.
- Experimental **SNI-based filtering** that works independently of DNS settings, preventing unauthorized or malicious DNS changes from bypassing the filter.
- Optional health check: Sends a ping request ensuring continuous monitoring and alerting for the workflow execution, or messages a Discord webhook with progress.

## Usage

### Prerequisites

1. Node.js installed on your machine
2. Cloudflare [Zero Trust](https://one.dash.cloudflare.com/) account - the Free plan is enough. Use the Cloudflare [documentation](https://developers.cloudflare.com/cloudflare-one/) for details.
3. Cloudflare email, API **token** with Zero Trust read and edit permissions, and account ID. See [here](https://github.com/mrrfv/cloudflare-gateway-pihole-scripts/blob/main/extended_guide.md#cloudflare_api_token) for more information about how to create the token.
4. A file containing the domains you want to block - **max 300,000 domains for the free plan** - in the working directory named `blocklist.txt`. Mullvad provides awesome [DNS blocklists](https://github.com/mullvad/dns-blocklists) that work well with this project. A script that downloads recommended blocklists, `download_lists.js`, is included.
5. Optional: You can whitelist domains by putting them in a file `allowlist.txt`. You can also use the `get_recomended_whitelist.sh` Bash script to get the recommended whitelists.
6. Optional: A Discord (or similar) webhook URL to send notifications to.

### Running locally

1. Clone this repository.
2. Run `npm install` to install dependencies.
3. Copy `.env.example` to `.env` and fill in the values.
4. If you haven't downloaded any filters yourself, run the `node download_lists.js` command to download recommended filter lists (OISD Small and AdAway; about 50 000 domains).
5. Run `node cf_list_create.js` to create the lists in Cloudflare Gateway. This will take a while.
6. Run `node cf_gateway_rule_create.js` to create the firewall rule in Cloudflare Gateway.
7. Profit! Time is money after all. You can update the lists by repeating steps 4, 5 and 6.

### Running in GitHub Actions

This fork runs the code from the exact repository commit checked out by
[Update Filter Lists](.github/workflows/main.yml), not the upstream `v1` branch.
The workflow is triggered by:

- The schedule `17 */3 * * *`: once every three hours at minute 17 (UTC).
- A push to `main`, unless CI is explicitly skipped.
- The optional **Run workflow** button in Actions.

To confirm the schedule itself worked, look for a run with the `schedule`
event and a successful **Create or update rules and lists** step. A successful
`push` or `workflow_dispatch` run is not proof the schedule fired. The separate
Docker/container publishing workflow does not determine Gateway sync success.

Required repository secrets: `CLOUDFLARE_API_TOKEN` (Zero Trust Read and Write)
and `CLOUDFLARE_ACCOUNT_ID`. Optional secrets: `CLOUDFLARE_LIST_ITEM_LIMIT`,
`PING_URL`, and `DISCORD_WEBHOOK_URL`. Optional repository variables:
`ALLOWLIST_URLS`, `BLOCKLIST_URLS` (one URL per line), and `BLOCK_PAGE_ENABLED`.
The built-in sources are used when source variables are empty.

The workflow uses the repository's `.node-version` and lockfile, runs
`node --test`, validates sources, previews the changes, and uploads an encrypted
snapshot before applying. It does not cancel a sync that is already writing.
The normal job uses `contents: read`; only the scheduled keepalive job has
`actions: write`. The workflow stops if run in a private repository without an
approved backup destination; it is configured for this public fork.

### Read-only Gateway preview

```sh
npm ci
npm run download
npm run preview
npm run preview -- --details
```

`preview` uses only GET requests and accepts a Zero Trust Read token with
the account ID. It reports additions, removals, affected chunks and new lists
without touching Cloudflare rules or lists. The default output shows counts;
`--details` lists domains. The separate `npm run dry` checks local inputs
without comparing them with Cloudflare.

The same plan drives preview and apply. Apply refuses an empty blocklist, an
incomplete list inventory, or a removal over the configured threshold (20%
by default; local override: `CGPS_MAX_REMOVAL_PERCENT`). Each source must
download successfully and contain at least one usable domain. A failed or
invalid source leaves the previous merged input intact and stops the run.
Transient reads retry at most four attempts. Ambiguous list writes are checked
against fresh Cloudflare data instead of being repeated blindly.

#### Private snapshots and recovery

`npm run preview -- --snapshot=/path/to/private/before.json` saves a checksummed,
account-bound snapshot outside the repository without changing Cloudflare.
Existing snapshots are never overwritten. In Actions, only the encrypted
`gateway-before.cms` is uploaded, for three days, before any apply step.
The workflow stops if backup upload fails or the live lists no longer match
the snapshot at apply time. GitHub contains only the public certificate.

To inspect a possible recovery, decrypt the artifact with the separately
stored private key, then compare the backup with a fresh private snapshot:

```sh
umask 077
openssl cms -decrypt -binary -inform DER -in gateway-before.cms \
  -recip .github/gateway-backup-recipient.pem -inkey /private/recovery-key.pem \
  | gzip -dc > /private/before.json
npm run preview -- --snapshot=/private/current.json
npm run restore-preview -- /private/before.json /private/current.json
```

The offline recovery preview reports item and description changes. Missing,
renamed, and new lists require manual review. It does not restore, delete
lists, or update DNS rules. Never publish the private key or plaintext backup.

### Docker image for this fork

The [container workflow](.github/workflows/build.yml) builds the checked-out
commit for `linux/amd64` and `linux/arm64`, publishes it to
`ghcr.io/kkffu/cloudflare-gateway-pihole-scripts`, and verifies both platforms
at the published digest. Relevant changes on `main`, published releases, and
the Docker workflow's **Run workflow** button can trigger it independently of
the DNS sync. On `main`, the package receives `main`, `latest`, and commit
tags. Release builds also receive their release tag. Authenticate to GHCR
when the package requires access. Building or publishing does not run the
container or touch your Cloudflare account.

### December 2026 changes in this fork

- Corrected the three-hour cron and kept push and manual triggers distinct.
- Switched from the moving upstream `v1` branch to the reviewed fork checkout,
  pinned workflow actions, and prevented cancellation of in-flight syncs.
- Added a read-only diff with per-list counts, source validation with atomic
  local replacement, and guards for incomplete reads and excessive removals.
- Added bounded read retries and verification of ambiguous writes rather than
  replaying them.
- Added private snapshots, authenticated encryption of CI backups, offline
  recovery preview, and a final no-drift check before applying a plan.
- Added tests for GET-only preview, a 64,000-domain fixture, incomplete API
  responses, source failure, write interruption, snapshots, and the apply gate.
  The 23-test suite passed on Node.js 26.13.1.

### DNS setup for Cloudflare Gateway

1. Go to your Cloudflare Zero Trust dashboard, and navigate to Networks -> Resolvers & Proxies -> DNS locations.
2. Click on the default location or create one if it doesn't exist.
3. Configure your router or device based on the provided DNS addresses.

Alternatively, you can install the Cloudflare WARP client and log in to Zero Trust. This method proxies your traffic over Cloudflare servers, meaning it works similarly to a commercial VPN. You need to do this if you want to use the SNI-based filtering feature, as it requires Cloudflare to inspect your raw traffic (HTTPS remains encrypted if "TLS decryption" is disabled).

### Malware blocking

The default filter lists are only optimized for ad & tracker blocking because Cloudflare Zero Trust itself comes with much more advanced security features. It's recommended that you create your own Cloudflare Gateway firewall policies that leverage those features on top of CGPS.

### Dry runs

To see if e.g. your filter lists are valid without actually changing anything in your Cloudflare account, you can set the `DRY_RUN` environment variable to 1, either in `.env` or the regular way. This will only print info such as the lists that would be created or the amount of duplicate domains to the console.

**Warning:** This currently only works for `cf_list_create.js`.

<!-- markdownlint-disable-next-line MD026 -->
## Why not...

### Pi-hole or Adguard Home?

- Complex setup to get it working outside your home
- Requires a Raspberry Pi

### NextDNS?

- DNS filtering is disabled after 300,000 queries per month on the free plan

### Cloudflare Gateway?

- Requires a valid payment card or PayPal account
- Limit of 300k domains on the free plan

### a hosts file?

- Potential performance issues, especially on [Windows](https://github.com/StevenBlack/hosts/issues/93)
- No filter updates
- Doesn't work for your mobile device
- No statistics on how many domains you've blocked

## License

MIT License. See `LICENSE` for more information.
