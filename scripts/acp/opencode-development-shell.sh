#!/bin/sh
# OpenCode V2 resolves this as a compatible bash and invokes exactly -c <command>.
# Host broker consumes the approved command and runs a separate namespace.
exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 /usr/bin/python3 /bridge/dev-shell/client.py "$@"
