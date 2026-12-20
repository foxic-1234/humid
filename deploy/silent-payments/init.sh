#!/bin/sh
# Writes .env with fresh secrets. An existing .env is left alone: its keys cannot be recovered.
set -eu
cd "$(dirname "$0")"
if [ -e .env ]; then
	echo ".env already exists, nothing to do" >&2
	exit 0
fi
umask 077
sed \
	-e "s/^ELEMENTSD_RPC_PASS=$/ELEMENTSD_RPC_PASS=$(openssl rand -hex 24)/" \
	-e "s/^TESTNET_KMS_MASTER_KEY=$/TESTNET_KMS_MASTER_KEY=$(openssl rand -hex 32)/" \
	-e "s/^MAINNET_KMS_MASTER_KEY=$/MAINNET_KMS_MASTER_KEY=$(openssl rand -hex 32)/" \
	.env.example > .env
echo "Wrote $(pwd)/.env. Choose the networks in COMPOSE_PROFILES, then: docker compose up -d --build"
