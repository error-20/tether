#!/bin/sh
exec ssh -q -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=10 -p ${SSH_PORT:-2240} root@127.0.0.1 "$@"
