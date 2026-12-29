#!/usr/bin/env bash
# Run from the checkout as the same Linux account that owns prompt-relay.service.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")/../.."
mode=${1:-}
case "$mode" in
  check|test|issue|renew) ;;
  *) echo 'Usage: bash deploy/linux/https.sh check | test | issue | renew' >&2; exit 2 ;;
esac
ip=$(node --env-file=.env -p 'process.env.RELAY_HOST')
node -e "if (!require('node:net').isIPv4(process.argv[1])) process.exit(1)" "$ip"
mkdir -p private/acme-bin
exec 9> private/acme.lock
flock -n 9 || { echo 'Another certificate operation is active.' >&2; exit 1; }
client=private/acme-bin/acme.sh
digest=b605e8d65db2002d4c54d1f065d67c3317b7758cf1fe2ebb61bbefc5635d2c7b
if [[ ! -f "$client" ]]; then
  curl -fsSL --max-time 45 -o "$client.download" https://raw.githubusercontent.com/acmesh-official/acme.sh/3.1.8/acme.sh
  echo "$digest  $client.download" | sha256sum -c -
  mv "$client.download" "$client"
fi
echo "$digest  $client" | sha256sum -c -
image=python:3.12-bookworm
if [[ -f private/acme-image ]]; then image=$(cat private/acme-image); fi
if ! docker image inspect "$image" >/dev/null 2>&1; then docker pull "$image"; fi
image=$(docker image inspect --format '{{.Id}}' "$image")
container=(docker run --rm --user "$(id -u):$(id -g)" --cap-drop=ALL --security-opt=no-new-privileges
  -e HOME=/acme --read-only --tmpfs /tmp:rw,nosuid,nodev,mode=1777
  -v "$PWD/$client:/acme.sh:ro")
# Select DNS validation explicitly. Never try to publish port 443 in DNS mode.
method=${2:-ip}
case "$method" in
  ip)
    target=$ip
    prefix=acme
    live=private/public-tls
    renew_before=259200
    identity=(-checkip "$target")
    verify=(-verify_ip "$target")
    validation=(--alpn --listen-v4 --tlsport 8443 --cert-profile shortlived --days 3)
    container+=(-p 443:8443/tcp)
    ;;
  duckdns)
    target=$(node --env-file=.env -p 'process.env.RELAY_DOMAIN?.toLowerCase() || ""')
    if [[ ! "$target" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.duckdns\.org$ ]]; then
      echo 'Set RELAY_DOMAIN in .env to the DuckDNS hostname.' >&2
      exit 1
    fi
    prefix=duckdns
    live=private/domain-tls
    renew_before=1728000
    identity=(-checkhost "$target")
    verify=(-verify_hostname "$target")
    hook=private/acme-bin/dns_duckdns.sh
    hook_digest=8be535b8d6270b7a37671da954d89c896df7af29c2f38d5029054ec315fe77af
    if [[ ! -f "$hook" ]]; then
      curl -fsSL --max-time 45 -o "$hook.download" https://raw.githubusercontent.com/acmesh-official/acme.sh/3.1.8/dnsapi/dns_duckdns.sh
      echo "$hook_digest  $hook.download" | sha256sum -c -
      mv "$hook.download" "$hook"
    fi
    echo "$hook_digest  $hook" | sha256sum -c -
    if [[ ! -f private/duckdns-token || $(stat -c %a private/duckdns-token) != 600 ]] ||
        ! grep -Eq '^[a-fA-F0-9-]{36}$' private/duckdns-token; then
      echo 'Check private/duckdns-token and its permissions (0600).' >&2
      exit 1
    fi
    validation=(--dns dns_duckdns --dnssleep 75 --days 30)
    container+=(-v "$PWD/$hook:/dnsapi/dns_duckdns.sh:ro" -v "$PWD/private/duckdns-token:/run/duckdns-token:ro")
    ;;
  *) echo 'Expected ip or duckdns.' >&2; exit 2 ;;
esac
if [[ "$mode" == check ]]; then
  if [[ "$method" == ip ]] && ss -Hlt 'sport = :443' | grep -q .; then
    echo 'TCP 443 is in use.' >&2
    exit 1
  fi
  docker run --rm --cap-drop=ALL --security-opt=no-new-privileges --read-only \
    -v "$PWD/$client:/acme.sh:ro" "$image" bash -ec '
    command -v curl openssl
    bash /acme.sh --version
    curl -fsS --max-time 15 https://acme-v02.api.letsencrypt.org/directory | grep shortlived'
  echo 'Local checks passed. Use test to check validation.'
  exit
fi
state=private/$prefix-production
ca=https://acme-v02.api.letsencrypt.org/directory
if [[ "$mode" == test ]]; then
  state=private/$prefix-staging
  ca=https://acme-staging-v02.api.letsencrypt.org/directory
fi
output="$state/output"
mkdir -p "$output"
if [[ "$mode" == renew && ! -s "$output/cert.pem" ]]; then
  echo 'Run issue first.' >&2
  exit 1
fi

# Keep the working certificate separate from the ACME client's output until validation succeeds.
if [[ ! -s "$output/cert.pem" ]] || ! openssl x509 -in "$output/cert.pem" -checkend "$renew_before" -noout ||
    ! openssl x509 -in "$output/cert.pem" -noout "${identity[@]}" | grep -q 'does match'; then
  "${container[@]}" -v "$PWD/$state:/acme:rw" "$image" bash -ec '
    umask 077
    if [[ -f /run/duckdns-token ]]; then export DuckDNS_Token="$(cat /run/duckdns-token)"; fi
    exec bash /acme.sh --home /acme "$@"
  ' relay --server "$ca" --issue "${validation[@]}" --keylength ec-384 -d "$target" \
    --key-file /acme/output/key.pem --fullchain-file /acme/output/cert.pem --no-color 2>&1 |
    sed -u -E '/BEGIN CERTIFICATE/,/END CERTIFICATE/d; /THUMBPRINT|PRIVATE KEY|token=|account key|authz/d;s/([a-zA-Z0-9_-]{32,})/[redacted]/g'
fi
node --input-type=module - "$target" "$output" "$method" <<'JS'
import {readFileSync} from 'node:fs';
import {createSecureContext} from 'node:tls';
import {X509Certificate} from 'node:crypto';
const [target,dir,method] = process.argv.slice(2);
const cert = readFileSync(dir+'/cert.pem');
const leaf = new X509Certificate(cert);
const match = method === 'ip' ? leaf.checkIP(target) : leaf.checkHost(target);
if (!match || Date.parse(leaf.validTo) <= Date.now()) throw new Error('Invalid certificate identity or validity');
createSecureContext({cert,key:readFileSync(dir+'/key.pem')});
console.log('Certificate expires',leaf.validTo);
JS
if [[ "$mode" == test ]]; then echo 'Staging test passed. No certificate installed.'; exit 0; fi
openssl verify -purpose sslserver "${verify[@]}" -untrusted "$output/cert.pem" "$output/cert.pem"
if [[ -f "$live/cert.pem" ]] && cmp -s "$output/cert.pem" "$live/cert.pem" &&
    cmp -s "$output/key.pem" "$live/key.pem"; then exit 0; fi
dir=$(mktemp -d private/tls-XXXXXXXX)
install -m 600 "$output/key.pem" "$output/cert.pem" "$dir/"
ln -s "$(basename "$dir")" "$dir.link"
mv -Tf "$dir.link" "$live"
if systemctl --user is-active --quiet prompt-relay.service; then
  systemctl --user kill --kill-who=main --signal=HUP prompt-relay.service
fi
