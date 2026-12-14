"""Report local workerd CPU and memory including the local binding simulators."""
import json
import os
from pathlib import Path
import sys

parent = int(sys.argv[1])
stats = {}
for path in Path("/proc").glob("[0-9]*/stat"):
    try:
        # The command name enclosed in parentheses may contain spaces.
        name, fields = path.read_text().split(") ", 1)
        fields = fields.split()
        stats[int(path.parent.name)] = (int(fields[1]), name.split("(", 1)[1], int(fields[11]) + int(fields[12]))
    except (OSError, ValueError):
        continue
cpu_ticks = peak_kib = processes = 0
for pid, (_, name, ticks) in stats.items():
    if name != "workerd":
        continue
    ancestor = pid
    while ancestor in stats and ancestor != parent:
        ancestor = stats[ancestor][0]
    if ancestor != parent:
        continue
    cpu_ticks += ticks
    status = Path(f"/proc/{pid}/status").read_text().splitlines()
    peak_kib += int(next(line.split()[1] for line in status if line.startswith("VmHWM:")))
    processes += 1
if not processes:
    raise RuntimeError("workerd was not found in the benchmark process tree")
print(json.dumps(dict(processes=processes, cpuSeconds=cpu_ticks/os.sysconf("SC_CLK_TCK"), sumPeakRssKiB=peak_kib)))
