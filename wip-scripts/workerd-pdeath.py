#!/usr/bin/env python3
import ctypes
import os
import sys

real = os.environ.get("WORKBENCH_WORKERD_BIN", "")
if not real:
    sys.stderr.write("workerd-pdeath: WORKBENCH_WORKERD_BIN is unset\n")
    sys.exit(1)
if os.getppid() == 1:
    sys.exit(0)
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(1, 9) != 0:
    sys.stderr.write(f"workerd-pdeath: prctl failed: {os.strerror(ctypes.get_errno())}\n")
    sys.exit(1)
if os.getppid() == 1:
    sys.exit(0)
os.execv(real, [real, *sys.argv[1:]])
