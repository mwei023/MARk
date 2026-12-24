# MARK webhook ingress

The router cannot forward ports, so MARK uses the existing named Cloudflare
Tunnel. Cloudflare terminates public HTTPS and sends traffic through the
outbound tunnel to local Nginx; Nginx exposes only MARK's webhook route. MARK
listens privately on `127.0.0.1:3101` and stores each delivery before returning
`202`, then processes it from a durable retry queue.

Apache already owns public port 80 and is left untouched. MARK's Nginx listener
uses `127.0.0.1:8081` only.

## Cloudflare DNS

Create a proxied CNAME record in the `mwei.co.ke` zone:

- Name: `mark`
- Target: `00b60aa3-57d2-4fd9-9f3f-33192b4cad48.cfargotunnel.com`
- Proxy: on

No A record, router forwarding, or origin certificate is needed.

## Install the local services

The current Cloudflare Tunnel service is failing because its config points to a
credential file that does not exist. The deploy script backs up the current
config, points it at the existing root-owned tunnel credential, preserves the
other configured routes, adds MARK, and installs the API and Nginx services. It
disables only the unused packaged Nginx default site so it does not compete
with Apache.

From the repository root, run:

```sh
npm --prefix app run build
sudo deploy/install-mark-ingress.sh
```

The host requires a sudo password, which this session cannot provide. The
script and its configuration are ready at `deploy/install-mark-ingress.sh`.

## Observe the running system

MARK runs as the local `mark-api.service`. Inspect it and follow its logs with:

```sh
sudo systemctl status mark-api.service
sudo journalctl -u mark-api.service -f
```

The API is bound to loopback. From the host, query health, incidents, pending
approvals, and measured outcomes with:

```sh
curl -s http://127.0.0.1:3101/api/health | jq
curl -s http://127.0.0.1:3101/api/incidents | jq
curl -s http://127.0.0.1:3101/api/approvals | jq
curl -s http://127.0.0.1:3101/api/metrics/outcomes | jq
```

GitHub delivery attempts and workflow outcomes are also visible under the
repository's **Settings → Webhooks → Recent Deliveries** and **Actions** tabs.

## GitHub webhook

Configure the repository webhook URL as
`https://mark.mwei.co.ke/webhooks/github`, set its secret to the value of
`GITHUB_WEBHOOK_SECRET` in `app/.env`, and subscribe to `Workflow runs`.
MARK verifies the signature and allowlists the repository from
`MARK_REPOSITORIES` in the same environment file.

## Local fix proposals and approvals

The ingress intentionally exposes only `/webhooks/github`. Proposal and
approval endpoints are available on the local API at `127.0.0.1:3101`; do not
add them to the public Nginx or Cloudflare routes. Apply schema updates after
deploying changes with `npm --prefix app run db:migrate`.

`POST /api/incidents/:id/proposals` accepts a title, reason, and replacement
contents for one to five existing text files. It captures the current base
commit and file versions, returns before/after content for review, and creates
a pending approval. The returned HMAC-signed `approvalToken` expires after 15
minutes and is one-time. Set `MARK_APPROVAL_SECRET` to a random value of at
least 32 bytes; `JWT_SECRET` is used only as a fallback.

MARK can prepare a rule-based ALSA CI patch when the verified compiler error
matches and the failing branch has a compatible Ubuntu workflow. This only
creates a pending proposal. List pending requests with `GET /api/approvals`,
then request a one-time token with `POST /api/approvals/:id/token`. Decide with
`POST /api/approvals/:id/decision`, passing the token and `approved: true` or
`false`. Approval creates a draft pull request from the reviewed file contents;
it never merges the request. The base branch and file versions must still match
the versions shown during review. Secret-bearing files and known credential
patterns are rejected.

Once a draft PR is created, MARK correlates its workflow runs and pull-request
updates to the original incident using the approval ID in the repair branch.
A merged repair remains under observation until its workflow passes on the
merge commit; only then does MARK resolve the incident. The local
`GET /api/metrics/outcomes` endpoint reports measured incident latency,
resolution, human-intervention, proposal, PR, and verification counts.
