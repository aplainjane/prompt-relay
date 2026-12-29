#!/usr/bin/env bash
set -eu
umask 077
cd -- "$(dirname -- "$0")/../.."
printf 'This resets the Relay account. After restart, create the account in your browser using this temporary password.\n'
read -r -s -p 'Temporary Relay password: ' first
printf '\n'
read -r -s -p 'Repeat password: ' second
printf '\n'
if [[ -z "$first" || "$first" != "$second" || ${#first} -gt 256 ]]; then
  printf 'Invalid input or mismatch\n' >&2
  exit 1
fi
printf '%s' "$first" | node --input-type=module -e '
  import { randomBytes, pbkdf2Sync } from "node:crypto";
  import { readFileSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
  const salt = randomBytes(24);
  const digest = pbkdf2Sync(readFileSync(0),salt,600000,32,"sha256");
  const data = JSON.stringify({salt:salt.toString("hex"),digest:digest.toString("hex")});
  mkdirSync("private",{recursive:true,mode:0o700});
  const temp = "private/auth." + process.pid;
  writeFileSync(temp,data,{mode:0o600,flag:"wx"});
  renameSync(temp,"private/auth.json");
'
