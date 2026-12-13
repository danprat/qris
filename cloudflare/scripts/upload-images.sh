#!/usr/bin/env bash
# Mengunggah gambar QRIS dari folder -qris-dir server Go ke R2 bucket Worker,
# dengan nama berkas yang sama supaya kolom merchant.image_file tetap valid.
#
#   ./scripts/upload-images.sh [folder-gambar]
set -euo pipefail

DIR="${1:-../qris-images}"
BUCKET="${BUCKET:-qris-images}"

if [[ ! -d "${DIR}" ]]; then
  echo "folder tidak ditemukan: ${DIR}"
  exit 1
fi

shopt -s nullglob
files=("${DIR}"/*)
if [[ ${#files[@]} -eq 0 ]]; then
  echo "tidak ada berkas di ${DIR}"
  exit 0
fi

for f in "${files[@]}"; do
  name="$(basename "${f}")"
  case "${name}" in
    *.png) type="image/png" ;;
    *.jpg|*.jpeg) type="image/jpeg" ;;
    *) type="application/octet-stream" ;;
  esac
  echo "→ ${name} (${type})"
  npx wrangler r2 object put "${BUCKET}/${name}" --file "${f}" --content-type "${type}" --remote
done

echo "selesai: ${#files[@]} berkas diunggah ke ${BUCKET}"
