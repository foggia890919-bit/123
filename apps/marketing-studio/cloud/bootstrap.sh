#!/usr/bin/env bash
# Invoked under a session-local setup lock. The durable mount is exclusively writable.
set -euo pipefail
umask 077
source_dir=$1
release_dir=$2
mountpoint -q /data
if ! test -w /data; then
  sudo chown "$(id -u):$(id -g)" /data
fi
if ! test -d "$release_dir"; then
  if ! command -v espeak-ng >/dev/null || ! test -s /usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc; then
    sudo apt-get -qq update
    sudo env DEBIAN_FRONTEND=noninteractive apt-get -qq install -y --no-install-recommends fonts-noto-cjk espeak-ng
  fi
  # Keep a stable venv path because installed scripts use absolute shebangs.
  venv="${release_dir}.venv"
  python3 -m venv "$venv"
  "$venv/bin/python" -m pip -q install --disable-pip-version-check -r "$source_dir/requirements.txt" imageio-ffmpeg==0.6.0
  "$venv/bin/python" -c 'import imageio_ffmpeg,subprocess; from PIL import ImageFont; ImageFont.truetype("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",32); subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(),"-version"],check=True,stdout=subprocess.DEVNULL)'
  espeak-ng -v ko -w /dev/null '검사'
  mv -T "$source_dir" "$release_dir"
else
  # Remove only the unused, internally generated upload directory.
  case "$source_dir" in /tmp/yk-studio-stage-*) rm -rf -- "$source_dir";; *) exit 1;; esac
fi
