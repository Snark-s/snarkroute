"""Starts WanGP's own wgp.py for the stdio MCP connection. WanGP itself is not changed.

On Windows a DLL that touches the standard input while another thread is blocked reading that same pipe waits for ever:
WanGP loads scipy during the first generation, when the MCP server is already reading commands (24.12.2026, seen in a
stack dump). The command pipe therefore moves to another descriptor, and the standard input becomes an empty device.
"""
import io
import os
import runpy
import sys

# wgp.py starts itself again as a child (installation/restart.py) with this same command; the child inherits the pipe.
if "_WANGP_LAUNCH_CHILD" in os.environ:
    commands = os.dup(0)
    empty = os.open(os.devnull, os.O_RDONLY)
    os.dup2(empty, 0)
    os.close(empty)
    sys.stdin = io.TextIOWrapper(io.BufferedReader(io.FileIO(commands, "rb")), encoding="utf-8")

root = os.getcwd()
sys.path[0] = root
sys.argv = [os.path.join(root, "wgp.py"), *sys.argv[1:]]
runpy.run_path(sys.argv[0], run_name="__main__")
