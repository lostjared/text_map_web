import hashlib
import sys
import time
from pathlib import Path


def version_bundle(page: Path) -> None:
    scripts = ("text-map-ui.js", "TextMap.js")
    html = page.read_text(encoding="utf-8")
    digest = hashlib.sha256(html.encode("utf-8"))
    for asset in (*scripts, "TextMap.wasm", "TextMap.data", "mediabunny.mjs"):
        digest.update(hashlib.sha256(page.with_name(asset).read_bytes()).digest())
    version = digest.hexdigest()[:16]

    timestamp = time.time_ns() // 1_000_000
    for script in scripts:
        html = html.replace(script, f"{script}?={timestamp}")
    page.write_text(html, encoding="utf-8")
    versioned_page = page.with_name(f"{page.stem}-{version}{page.suffix}")
    versioned_page.write_text(html, encoding="utf-8")
    print(f"Versioned page: {versioned_page}")


if __name__ == "__main__":
    version_bundle(Path(sys.argv[1]))
