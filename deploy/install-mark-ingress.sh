#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this script with sudo from the repository root." >&2
  exit 1
fi

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
tunnel_id=00b60aa3-57d2-4fd9-9f3f-33192b4cad48

if [ ! -r "/etc/cloudflared/$tunnel_id.json" ]; then
  echo "Existing Cloudflare Tunnel credentials are missing: /etc/cloudflared/$tunnel_id.json" >&2
  exit 1
fi

backup_path="/etc/cloudflared/config.yml.bak.$(date +%Y%m%d%H%M%S)"
cp -a /etc/cloudflared/config.yml "$backup_path"

install -m 0644 "$repo_root/deploy/systemd/mark-api.service" /etc/systemd/system/mark-api.service
install -m 0644 "$repo_root/deploy/nginx/mark.mwei.co.ke.conf" /etc/nginx/conf.d/mark.mwei.co.ke.conf
install -m 0644 "$repo_root/deploy/cloudflared/config.yml" /etc/cloudflared/config.yml

# Apache owns public port 80. MARK's Nginx site uses loopback:8081, so disable
# the packaged Nginx default server rather than competing with Apache.
default_site=/etc/nginx/sites-enabled/default
if [ -L "$default_site" ]; then
  mv "$default_site" "/etc/nginx/sites-available/default.disabled-link.$(date +%Y%m%d%H%M%S)"
fi
# A previous installer attempt moved this symlink within sites-enabled, where
# Nginx's wildcard include still loaded it. Move any such backup out as well.
for disabled_site in /etc/nginx/sites-enabled/default.disabled.*; do
  if [ -L "$disabled_site" ]; then
    mv "$disabled_site" "/etc/nginx/sites-available/$(basename "$disabled_site")"
  fi
done

systemctl daemon-reload
docker start mark-postgres >/dev/null 2>&1 || true
systemctl enable --now mark-api.service
health=''
for attempt in $(seq 1 30); do
  health=$(curl --fail --silent --max-time 2 http://127.0.0.1:3101/api/health 2>/dev/null || true)
  if [ -n "$health" ]; then break; fi
  sleep 1
done
if [ -z "$health" ]; then
  echo "MARK did not become healthy. Check: systemctl status mark-api docker; docker logs mark-postgres" >&2
  exit 1
fi
printf '%s\n' "$health"
nginx -t
systemctl enable --now nginx.service
systemctl restart cloudflared.service
systemctl is-active --quiet cloudflared.service
echo "MARK ingress installed. Previous Cloudflare config backed up to $backup_path"
