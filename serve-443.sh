#!/usr/bin/env bash
# Run as the deployment user. Only publish HTTPS. The SSH connector shares the Unix socket.
set -euo pipefail
cd -- "$(dirname -- "$0")"
image=node:22-bookworm-slim
runtime=()
if [[ -s private/relay-base-image ]]; then
  # Offline hosts can reuse a local glibc image and the host's standalone Node binary.
  image=$(cat private/relay-base-image)
  runtime=(-v /usr/bin/node:/usr/local/bin/node:ro)
fi
exec /usr/bin/docker run --rm --init --name prompt-relay-https --pull=never \
  --read-only --user "$(id -u):$(id -g)" --cap-drop=ALL --security-opt=no-new-privileges \
  -p 0.0.0.0:443:443/tcp -e RELAY_PORT=443 -e RELAY_HTTP_PORT=0 \
  -w /relay -v "$PWD/.env:/relay/.env:ro" -v "$PWD/public:/relay/public:ro" \
  -v "$PWD/private:/relay/private:rw" -v "$PWD/server.mjs:/relay/server.mjs:ro" \
  -v "$PWD/auth.mjs:/relay/auth.mjs:ro" -v "$PWD/lan.mjs:/relay/lan.mjs:ro" \
  "${runtime[@]}" "$image" /usr/local/bin/node server.mjs
