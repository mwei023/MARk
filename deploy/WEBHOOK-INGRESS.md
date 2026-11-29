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

## GitHub webhook

Configure the repository webhook URL as
`https://mark.mwei.co.ke/webhooks/github`, set its secret to the value of
`GITHUB_WEBHOOK_SECRET` in `app/.env`, and subscribe to `Workflow runs`.
MARK verifies the signature and allowlists the repository from
`MARK_REPOSITORIES` in the same environment file.
