#!/bin/bash
# Read-only: are the 3 onboarding videos on the server, playable, and served properly? Usage: sudo bash video-check.sh
D=/var/lib/thesystem/files/public
for f in static-2adf92e1dc28cae3 static-b10cad76a874814a static-83295f387d0691b7; do
  echo "== $f.mp4 =="
  ls -la $D/$f.mp4 2>&1 | cut -c1-120
  command -v ffprobe >/dev/null && ffprobe -v error -show_entries stream=codec_name,profile,width,height,pix_fmt -show_entries format=duration,bit_rate -of default=nw=1 $D/$f.mp4 2>&1 | tr '\n' ' '; echo
  echo -n "moov at start? "; head -c 65536 $D/$f.mp4 2>/dev/null | grep -c moov
  echo "-- local app:";  curl -s -o /dev/null -w "%{http_code} %{content_type} %{size_download}B\n" -H "Range: bytes=0-99" http://127.0.0.1:8080/files/public/$f.mp4
  echo "-- public https:"; curl -s -o /dev/null -w "%{http_code} %{content_type} %{size_download}B %{time_total}s\n" -H "Range: bytes=0-99" https://thesystemplatform.com/files/public/$f.mp4
done
