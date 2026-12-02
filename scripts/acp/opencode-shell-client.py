import base64
import json
import os
import socket
import sys

if len(sys.argv) != 3 or sys.argv[1] != '-c':
    sys.exit(126)
cwd = os.getcwd()
# Admit the workspace policy and the sandbox's own /tmp root. Descendants of
# /tmp are refused: the broker's /tmp is empty for each command.
if not (cwd in ('/workspace', '/tmp') or cwd.startswith('/workspace/')) or '.git' in cwd.split('/'):
    sys.exit(126)
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
    connection.connect('/bridge/sh.sock')
    connection.sendall((json.dumps({'command': sys.argv[2], 'cwd': cwd}) + '\n').encode())
    with connection.makefile('rb') as frames:
        for frame in frames:
            if len(frame) > 2 * 1024 * 1024:
                sys.exit(126)
            message = json.loads(frame)
            if 'stdout' in message:
                sys.stdout.buffer.write(base64.b64decode(message['stdout'], validate=True))
                sys.stdout.buffer.flush()
            elif 'stderr' in message:
                sys.stderr.buffer.write(base64.b64decode(message['stderr'], validate=True))
                sys.stderr.buffer.flush()
            elif type(message.get('exit')) is int and 0 <= message['exit'] <= 255:
                sys.exit(message['exit'])
sys.exit(126)
