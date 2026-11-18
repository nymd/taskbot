import subprocess

NVIDIA_SMI_CMD = [
    "nvidia-smi",
    "--query-gpu=index,memory.free",
    "--format=csv,noheader,nounits",
]


def _free_mib_per_gpu(run) -> dict[int, int]:
    proc = run(NVIDIA_SMI_CMD, capture_output=True, text=True, timeout=10)
    if getattr(proc, "returncode", 1) != 0:
        raise RuntimeError("nvidia-smi failed")
    gpus: dict[int, int] = {}
    for line in (proc.stdout or "").splitlines():
        line = line.strip()
        if not line:
            continue
        idx_part, _, free_part = line.partition(",")
        gpus[int(idx_part.strip())] = int(float(free_part.strip()))
    return gpus


def pick_device(setting: str, min_free_mb: int, run=subprocess.run) -> str:
    if setting != "auto":
        return setting
    try:
        gpus = _free_mib_per_gpu(run)
    except Exception:
        return "cpu"
    best_idx = None
    best_free = -1
    for idx, free in gpus.items():
        if free > best_free:
            best_free = free
            best_idx = idx
    if best_idx is not None and best_free >= min_free_mb:
        return f"cuda:{best_idx}"
    return "cpu"
