#!/usr/bin/env bash
# Run from the checkout as the same Linux account that owns prompt-relay.service.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"
mode=${1:-}
case "$mode" in
  check|test|issue|renew) ;;
  *) echo 'Usage: bash https.sh check | test | issue | renew' >&2; exit 2 ;;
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
if [[ "$mode" == check ]]; then
  "${container[@]}" "$image" bash -ec '
    command -v curl openssl
    bash /acme.sh --version
    curl -fsS --max-time 15 https://acme-v02.api.letsencrypt.org/directory | grep shortlived'
  if ss -Hlt 'sport = :443' | grep -q .; then echo 'TCP 443 is in use.' >&2; exit 1; fi
  echo 'Local checks passed. Use test to check public reachability.'
  exit
fi
state=private/acme-production
ca=https://acme-v02.api.letsencrypt.org/directory
if [[ "$mode" == test ]]; then
  state=private/acme-staging
  ca=https://acme-staging-v02.api.letsencrypt.org/directory
fi
output="$state/output"
mkdir -p "$output"
if [[ "$mode" == renew && ! -s "$output/cert.pem" ]]; then
  echo 'Run issue first.' >&2
  exit 1
fi

# Keep the working certificate separate from the ACME client's output until validation succeeds.
if [[ ! -s "$output/cert.pem" ]] || ! openssl x509 -in "$output/cert.pem" -checkend 259200 -noout ||
    ! openssl x509 -in "$output/cert.pem" -noout -checkip "$ip" | grep -q 'does match'; then
  "${container[@]}" -v "$PWD/$state:/acme:rw" -p 443:8443/tcp "$image" \
    bash /acme.sh --home /acme --server "$ca" --issue --alpn --listen-v4 --tlsport 8443 \
    --cert-profile shortlived --keylength ec-256 --days 3 -d "$ip" \
    --key-file /acme/output/key.pem --fullchain-file /acme/output/cert.pem --no-color
fi
node --input-type=module - "$ip" "$output" <<'JS'
import {readFileSync} from 'node:fs';
import {createSecureContext} from 'node:tls';
import {X509Certificate} from 'node:crypto';
const [ip,dir] = process.argv.slice(2);
const cert = readFileSync(dir+'/cert.pem');
const leaf = new X509Certificate(cert);
if (!leaf.checkIP(ip) || Date.parse(leaf.validTo) <= Date.now()) throw new Error('Invalid IP or validity');
createSecureContext({cert,key:readFileSync(dir+'/key.pem')});
console.log('Certificate expires',leaf.validTo);
JS
if [[ "$mode" == test ]]; then echo 'Staging test passed. No certificate installed.'; exit 0; fi
openssl verify -purpose sslserver -verify_ip "$ip" -untrusted "$output/cert.pem" "$output/cert.pem"
if [[ -f private/public-tls/cert.pem ]] && cmp -s "$output/cert.pem" private/public-tls/cert.pem &&
    cmp -s "$output/key.pem" private/public-tls/key.pem; then exit 0; fi
dir=$(mktemp -d private/tls-XXXXXXXX)
install -m 600 "$output/key.pem" "$output/cert.pem" "$dir/"
ln -s "$(basename "$dir")" "$dir.link"
mv -Tf "$dir.link" private/public-tls
if systemctl --user is-active --quiet prompt-relay.service; then
  systemctl --user kill --kill-who=main --signal=HUP prompt-relay.service
fi
