"""Build a reproducible live-only archive. Include no machine-local runtime."""

import json
import re
import stat
import sys
from pathlib import Path, PurePosixPath
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = (
    "assets.mjs",
    "download.mjs",
    "instance.mjs",
    "launch.mjs",
    "process.mjs",
    "runtime.mjs",
    "runtime-lock.json",
    "web.mjs",
)
FRONTEND = frozenset(
    {"es6-promise", "events", "hls.js", "lucide-react", "mpegts.js", "react", "react-dom", "scheduler"}
)
JS = {".js", ".cjs", ".mjs", ".json"}
EXCLUDE = {
    "tests",
    "test",
    "fixtures",
    "benchmark",
    "benchmarks",
    "examples",
    "node_modules",
    "coverage",
    "__pycache__",
}


SERVER_DATA = frozenset(
    {
        "agent_icons/manifest.json",
        "hud_digits.json",
        "hud_signals.json",
        "hud_zones.json",
        "radar_allies.json",
        "radar_layouts.json",
        "radar_self.json",
        "radar_spike.json",
        "season/nicknames.json",
        "season/s4.json",
    }
)
MODULE = re.compile(r"(?:(?:bilibili|director|http|media|season)/)?[a-zA-Z][\w-]*\.(?:mjs|js|py)")
WEB_BUNDLE = re.compile(r"assets/[\w-]+-[\w-]{8,}\.(?:css|js)")
SENSITIVE = re.compile(
    rb"-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:SESSDATA|bili_jct)=[a-zA-Z0-9%._-]{16,}"
    rb"|(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]{30,}|/(?:Users|Volumes)/[^/\n]+/"
)


def include_source(path):
    """Limit the server to code and the specific public recognition / season tables."""
    return path != "index.mjs" and (path in SERVER_DATA or MODULE.fullmatch(path) is not None)


def read_public(path):
    if not path.is_file() or path.is_symlink():
        raise ValueError(f"Unexpected input {path.name}")
    data = path.read_bytes()
    if SENSITIVE.search(data):
        raise ValueError(f"Private content in {path.name}")
    return data


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def select(folder, extensions):
    if folder.is_symlink() or not folder.is_dir():
        raise ValueError(folder)
    for source in sorted(folder.rglob("*")):
        relative = source.relative_to(folder)
        if any(p.startswith(".") or p in EXCLUDE for p in relative.parts):
            continue
        if source.is_symlink():
            raise ValueError(source)
        if source.is_file() and source.suffix.lower() in extensions:
            yield source, relative.as_posix()


def dependencies(stage, files):
    """Only JS runtime files; keep full notices for bundled dependencies."""
    notices = []
    lock = read_json(stage / "package-lock.json")["packages"]
    for name, row in sorted(lock.items()):
        if not name or row.get("dev") or row.get("optional"):
            continue
        if not name.startswith("node_modules/") or ".." in PurePosixPath(name).parts:
            raise ValueError(name)
        package = stage / name
        meta = read_json(package / "package.json")
        if meta["version"] != row["version"] or row.get("license") not in {
            "MIT",
            "ISC",
            "Apache-2.0",
            "BSD-3-Clause",
        }:
            raise ValueError("Review dependency " + name)
        texts = [
            f.read_text(encoding="utf-8")
            for f in sorted(package.iterdir())
            if f.is_file() and f.name.lower().startswith(("licen", "notice", "copying"))
        ]
        if not texts:
            raise ValueError("Missing notices for " + name)
        notices.append(meta["name"] + " " + row["version"] + "\n" + "-" * 60 + "\n" + "\n".join(texts))
        if meta["name"] not in FRONTEND:
            for path, relative in select(package, JS):
                files[f"app/{name}/{relative}"] = path.read_bytes()
    files["app/THIRD_PARTY.txt"] = "\n\n".join(notices).encode()


def contents(stage):
    project = read_json(ROOT / "package.json")
    summary = {
        name: project[name]
        for name in ["name", "version", "type", "license", "repository", "engines", "private"]
    }
    files = {
        "LICENSE": (ROOT / "LICENSE").read_bytes(),
        "使用说明.txt": (ROOT / "docs" / "start.txt").read_bytes(),
        "app/NOTICE.md": read_public(ROOT / "NOTICE.md").replace(b"](LICENSE)", b"](../LICENSE)"),
        "app/bundle.json": json.dumps({"version": project["version"]}).encode(),
        "app/package.json": json.dumps(summary, indent=2).encode(),
        "app/requirements.txt": (ROOT / "requirements.txt").read_bytes(),
    }
    for name in ("Start.cmd", "Start.command", "start.sh"):
        data = read_public(ROOT / name).replace(b"\r\n", b"\n")
        files[name] = data.replace(b"\n", b"\r\n") if name.endswith(".cmd") else data
    for name in SCRIPTS:
        files["app/scripts/" + name] = read_public(ROOT / "scripts" / name)
    for path, relative in select(ROOT / "server", JS | {".py"}):
        if include_source(relative):
            files["app/server/" + relative] = read_public(path)
    for table in SERVER_DATA:
        if "app/server/" + table not in files:
            raise ValueError("Missing table " + table)
    for path, relative in select(ROOT / "dist", {".css", ".html", ".js", ".svg"}):
        if relative in {"index.html", "mark.svg"} or WEB_BUNDLE.fullmatch(relative):
            files["app/dist/" + relative] = read_public(path)
    dependencies(stage, files)
    for required in [
        "app/dist/index.html",
        "app/server/app.mjs",
        "app/server/live_worker.py",
        "app/node_modules/express/index.js",
        "app/node_modules/ws/index.js",
        "app/node_modules/qrcode/lib/index.js",
        "app/dist/mark.svg",
        "app/server/hud_match.py",
        "app/scripts/runtime-lock.json",
    ]:
        if not files.get(required):
            raise ValueError("Missing " + required)
    for asset in re.findall(rb'(?:href|src)="/(assets/[^"]+)"', files["app/dist/index.html"]):
        if "app/dist/" + asset.decode("utf-8") not in files:
            raise ValueError("Web entry references a missing file")
    return project["version"], files


def package(stage, output):
    version, files = contents(stage)
    names = set()
    temporary = stage / "viewer.zip"
    with ZipFile(temporary, "w", compression=ZIP_DEFLATED, compresslevel=9) as archive:
        for key, value in sorted(files.items()):
            name = PurePosixPath(f"bili-multiview-{version}/{key}")
            if (
                str(name).casefold() in names
                or name.is_absolute()
                or ".." in name.parts
                or any(part.startswith(".") for part in name.parts)
                or len(str(name)) > 200
            ):
                raise ValueError("Invalid release path " + str(name))
            names.add(str(name).casefold())
            entry = ZipInfo(str(name), (2026, 1, 1, 0, 0, 0))
            entry.create_system = 3
            mode = 0o755 if key in {"Start.command", "start.sh"} else 0o644
            entry.external_attr = (stat.S_IFREG | mode) << 16
            archive.writestr(entry, value, compress_type=ZIP_DEFLATED, compresslevel=9)
    with ZipFile(temporary) as archive:
        if archive.testzip() is not None:
            raise ValueError("Invalid compressed data")
    temporary.replace(output)
    print(f"{output.name} · {len(names)} files · {output.stat().st_size / 1048576:.2f} MiB")


if __name__ == "__main__":
    package(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
