#!/usr/bin/env bash
# ctl.sh get <key> | <key> <value>: the control rows in the lease store's database (Postgres on this host, A).
pq() { docker exec -i psqlbox psql --no-psqlrc -h "$(hostname -I | awk '{print $1}')" -p 7419 -U postgres -d omega -Atq -c "$1"; }
if [ "$1" = get ]; then pq "select v from ki102_ctl where k='$2'"; else pq "insert into ki102_ctl values ('$1','$2') on conflict (k) do update set v=excluded.v" >/dev/null; fi
