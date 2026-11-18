def pick_device(setting: str, min_free_mb: int) -> str:
    if setting != "auto":
        return setting
    try:
        import torch

        if not torch.cuda.is_available():
            return "cpu"
        best_idx = None
        best_free = -1
        for i in range(torch.cuda.device_count()):
            free, _total = torch.cuda.mem_get_info(i)
            if free > best_free:
                best_free = free
                best_idx = i
        if best_idx is not None and best_free >= min_free_mb * 1024 * 1024:
            return f"cuda:{best_idx}"
        return "cpu"
    except Exception:
        return "cpu"
