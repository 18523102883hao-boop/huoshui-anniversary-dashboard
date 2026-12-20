#!/usr/bin/env python3
"""Run one explicitly selected job with a shared, crash-safe advisory lock."""
import argparse
import fcntl
import os
from pathlib import Path
import subprocess
import sys

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('job', choices=['deals', 'workload', 'meeting'])
parser.add_argument('arguments', nargs=argparse.REMAINDER)
args = parser.parse_args()
scripts = {'deals': 'sync_deals.py', 'workload': 'sync_workload.py', 'meeting': 'meeting_drafts.py'}
state = os.environ.get('OPERATIONS_SYNC_STATE_DIR')
if not state or not Path(state).is_absolute() or not Path(state).is_dir():
    parser.error('OPERATIONS_SYNC_STATE_DIR must identify a private absolute directory')
root = Path(__file__).resolve().parent
with (Path(state) / 'operations-sync.lock').open('a') as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print('另一个经营作业正在运行，本次退出，稍后按原参数重跑', file=sys.stderr)
        sys.exit(75)
    # Inherit the lock so a killed supervisor cannot admit another active child.
    result = subprocess.run([sys.executable, str(root / scripts[args.job]), *args.arguments],
                            cwd=root, pass_fds=(lock.fileno(),), check=False)
    sys.exit(result.returncode)
