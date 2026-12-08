#!/usr/bin/env bash
# Read-only: row count of every data table, biggest first (no row contents). Usage: sudo bash /opt/thesystem/tools/table-counts.sh
ENVF=/etc/thesystem/env; DBURL="$(grep -m1 '^DATABASE_URL=' "$ENVF" | cut -d= -f2-)"; DBURL="${DBURL%\'}"; DBURL="${DBURL#\'}"
psql "$DBURL" -Atc "select relname, n_live_tup from pg_stat_user_tables where relname like 'e\_%' order by n_live_tup desc" | tr '|' ' ' | awk '{printf "%-34s %s\n",$1,$2}'
