import { padockEnv } from './config.js';

export function sixmHealth() {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    return { ready: false, message: 'SixM nécessite un agent Linux x86-64.' };
  }
  return { ready: true };
}

// The install runs as the instance user inside the isolated game container.
// Only the official Linux artifact is used. Never source a host script.
const boot = `
set -euo pipefail
cd /data
if [ ! -e sixm-server ]; then
  base=https://downloads.sixm.win/server
  tmp=$(mktemp -d .sixm-install.XXXXXXXX)
  trap 'rm -rf -- "$tmp"' EXIT
  get() { curl --fail --silent --show-error --location --proto '=https' --connect-timeout 15 --max-time 300 "$1" -o "$2"; }
  get "$base/latest.txt" "$tmp/version"
  version=$(tr -d '[:space:]' < "$tmp/version")
  [[ "$version" =~ ^[0-9]+([.][0-9]+){2,3}(-[0-9A-Za-z.]+)?$ ]] || { echo "Version SixM invalide" >&2; exit 1; }
  name="sixm-server-$version-linux-x64"
  url="$base/$version/$name.tar.gz"
  echo "Installation de SixM $version"
  get "$url.sha256" "$tmp/checksum"
  get "$url" "$tmp/release.tar.gz"
  hash=$(cut -d' ' -f1 "$tmp/checksum")
  [[ "$hash" =~ ^[a-fA-F0-9]{64}$ ]]
  echo "$hash  $tmp/release.tar.gz" | sha256sum -c -
  tar -xzf "$tmp/release.tar.gz" -C "$tmp" --no-same-owner
  (cd "$tmp/$name" && sha256sum --quiet -c SHA256SUMS && test -x start.sh)
  mv -T "$tmp/$name" sixm-server
  rm -rf -- "$tmp"
  trap - EXIT
fi
exec ./sixm-server/start.sh --data /data/sixm-data --address 0.0.0.0 --port "$1" --name "$2"
`;

export function sixmRuntime(input: { port: number; name: string }) {
  return {
    Image: padockEnv('SIXM_IMAGE') || 'ghcr.io/pelican-eggs/yolks:ubuntu',
    Env: ['HOME=/data', 'SIXM_AUTO_UPDATE=0'],
    Entrypoint: ['/bin/bash', '-c'], Cmd: [boot, 'sixm', String(input.port), input.name],
  };
}
