#!/bin/sh
# Supervisor Teneo Beacon CLI resmi. Jalan hanya kalau flag enabled ada;
# /teneo stop menghapus flag itu.
cd /workspace/teneo
while [ -f /workspace/teneo/enabled ]; do
  echo "$(date -Is) starting teneo-beacon" >> /workspace/teneo/teneo.log
  /workspace/teneo/teneo-beacon --quiet >> /workspace/teneo/teneo.log 2>&1
  echo "$(date -Is) teneo-beacon exited code $?, restart in 15s" >> /workspace/teneo/teneo.log
  sleep 15
done
echo "$(date -Is) teneo disabled, supervisor berhenti" >> /workspace/teneo/teneo.log
