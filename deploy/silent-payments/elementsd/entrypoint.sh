#!/bin/sh
# Writes the RPC credentials to a private file, so they show up neither in `ps` nor in the command.
set -eu
: "${ELEMENTS_CHAIN:?liquidv1 or liquidtestnet}"
: "${ELEMENTSD_RPC_USER:?}" "${ELEMENTSD_RPC_PASS:?}"
umask 077
conf=/data/rpc.conf
cat > "$conf" <<CONF
chain=$ELEMENTS_CHAIN
server=1
txindex=${ELEMENTS_TXINDEX:-1}
dbcache=${ELEMENTS_DBCACHE:-1024}
# Blocks are only indexed, nothing is spent on their say-so: no bitcoind is needed.
validatepegin=0
disablewallet=1
printtoconsole=1
# The same log in a file would grow without a limit; Docker keeps the last of it.
nodebuglogfile=1
rpcuser=$ELEMENTSD_RPC_USER
rpcpassword=$ELEMENTSD_RPC_PASS
rpcthreads=16
rpcworkqueue=256
[$ELEMENTS_CHAIN]
rpcbind=0.0.0.0
rpcport=7041
# The port is published nowhere: only the compose network reaches it.
rpcallowip=0.0.0.0/0
CONF
# Elements drops a peer that takes over two seconds for a block the others wait for; on a stretch of
# full blocks that can be every peer. A single one is never dropped for it.
if [ -n "${ELEMENTS_CONNECT:-}" ]; then
	set -- -connect="$ELEMENTS_CONNECT" "$@"
fi
exec elementsd -datadir=/data -conf="$conf" "$@"
