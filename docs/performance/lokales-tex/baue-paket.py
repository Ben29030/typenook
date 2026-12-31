#!/usr/bin/env python3
"""Baut die Testpakete für Mac (arm64) und Windows (x64) außerhalb des Repositorys.

Aufruf: baue-paket.py ZIELORDNER [LADEORDNER]
TeX-Pakete stammen aus dem installierten TeX Live 2026 dieses Macs. LADEORDNER enthält die geprüften Downloads:
*.windows.tar.xz, node-*-win-x64.zip und den Ordner busytex/. Ohne ihn entsteht nur der native Teil für den Mac.
"""
import os, re, shutil, subprocess, sys, tarfile, zipfile
from pathlib import Path

TL = Path("/usr/local/texlive/2026")
HERE = Path(__file__).resolve().parent
PACKAGES = """collection-basic collection-latex collection-latexrecommended collection-luatex collection-langgerman
koma-script biblatex biber csquotes latexmk pgf""".split()
# luatex liefert lua53w64.dll, luatex.dll und die Laufzeit-DLLs, ohne die luahbtex und latexmk.exe nicht starten.
WIN_ARCHIVES = "kpathsea luatex luahbtex latex-bin latexmk biber texlive.infra tlperl".split()
WASM = "busytex.js busytex.wasm busytex_pipeline.js busytex_worker.js busytex_biber.js biber.js biber.wasm biber.data texlive-extra.js texlive-extra.data".split()

def package_files():
    db, name, section = {}, None, None
    for line in open(TL / "tlpkg/texlive.tlpdb", encoding="utf-8"):
        line = line.rstrip("\n")
        if line.startswith("name "):
            name, section = line[5:], None
            db[name] = ([], [])
        elif line.startswith("depend "):
            db[name][0].append(line[7:])
        elif line.startswith(" "):
            if section == "runfiles":
                db[name][1].append(line.split()[0])
        else:
            section = line.split()[0] if line else None
    seen, todo = set(), list(PACKAGES)
    while todo:
        p = todo.pop()
        if p in seen or p not in db:
            continue
        seen.add(p)
        todo += [d for d in db[p][0] if not d.endswith(".ARCH")]
    files = {f for p in seen for f in db[p][1]}
    return sorted(f for f in files if f.startswith("texmf-dist/") and (TL / f).exists())

def tex_tree(dest):
    for f in package_files():
        (dest / f).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(TL / f, dest / f)
    # Alle beschreibbaren TeX-Bäume bleiben im Paketordner, wie bei `install-tl -portable`.
    (dest / "texmf.cnf").write_text(
        "TEXMFLOCAL = $SELFAUTOPARENT/texmf-local\nTEXMFHOME = $TEXMFLOCAL\n"
        "TEXMFSYSVAR = $SELFAUTOPARENT/texmf-var\nTEXMFVAR = $TEXMFSYSVAR\n"
        "TEXMFSYSCONFIG = $SELFAUTOPARENT/texmf-config\nTEXMFCONFIG = $TEXMFSYSCONFIG\n")
    conf = dest / "texmf-var/tex/generic/config"
    conf.mkdir(parents=True)
    present = {p.name for p in (dest / "texmf-dist/tex/generic").rglob("*") if p.is_file()}
    for name in ("language.dat", "language.def"):
        keep = []
        for line in open(TL / "texmf-var/tex/generic/config" / name, encoding="utf-8"):
            m = re.match(r"^\s*(?:\\addlanguage\{[^}]*\}\{([^}]+)\}|[^\s%=\\]+\s+(\S+))", line)
            if not m or (m[1] or m[2]) in present:
                keep.append(line)
        (conf / name).write_text("".join(keep), encoding="utf-8")
    shutil.copy2(TL / "texmf-var/tex/generic/config/language.dat.lua", conf)
    maps = "texmf-var/fonts/map/pdftex/updmap"
    (dest / maps).mkdir(parents=True)
    shutil.copy2(TL / maps / "pdftex.map", dest / maps)
    for tree in ("texmf-dist", "texmf-var"):
        subprocess.run([TL / "bin/universal-darwin/mktexlsr", "--quiet", dest / tree], check=True)

def app(dest, wasm):
    shutil.copytree(HERE / "app", dest / "app")
    shutil.copytree(HERE / "testdokument", dest / "app/testdokument")
    shutil.copytree(TL / "texmf-dist/tex/generic/babel-german", dest / "app/zusatz")
    if wasm:
        (dest / "app/wasm").mkdir()
        for f in WASM:
            shutil.copy2(wasm / f, dest / "app/wasm" / f)
    shutil.copy2(HERE / "ANLEITUNG.txt", dest)

def mac(dest, wasm):
    tex_tree(dest / "tex")
    src, out = TL / "bin/universal-darwin", dest / "tex/bin/universal-darwin"
    out.mkdir(parents=True)
    # Nur arm64. Biber braucht sonst beim Start lipo mit einer Option, die Xcode 27 nicht mehr kennt.
    for f in ("luahbtex", "kpsewhich", "biber"):
        subprocess.run(["lipo", src / f, "-thin", "arm64", "-output", out / f], check=True)
    (out / "lualatex").symlink_to("luahbtex")
    (out / "latexmk").symlink_to("../../texmf-dist/scripts/latexmk/latexmk.pl")
    app(dest, wasm)
    shutil.copy2(HERE / "START.command", dest)
    os.chmod(dest / "START.command", 0o755)

def windows(dest, load, wasm):
    tex_tree(dest / "tex")
    for name in WIN_ARCHIVES:
        with tarfile.open(load / f"{name}.windows.tar.xz") as t:
            t.extractall(dest / "tex", filter="data", members=[m for m in t if not m.name.startswith(("tlpkg/tlpobj", "tlpkg/installer"))])
    unused = "dvilualatex.exe latex.exe pdflatex.exe dviluatex.exe luatex.exe texluac.exe mktexlsr.exe mktexupd.exe tlmgr.bat"
    for f in unused.split():
        (dest / "tex/bin/windows" / f).unlink(missing_ok=True)
    # tlpkg/installer enthält curl, wget und Entpacker, die der Test nicht braucht.
    (dest / "node").mkdir()
    with zipfile.ZipFile(next(load.glob("node-*-win-x64.zip"))) as z:
        for part in ("node.exe", "LICENSE"):
            n = next(i for i in z.namelist() if i.count("/") == 1 and i.endswith("/" + part))
            (dest / "node" / part).write_bytes(z.read(n))
    app(dest, wasm)
    # cmd erwartet CRLF.
    for f in ("START.cmd",):
        (dest / f).write_bytes((HERE / f).read_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n"))
    text = (dest / "ANLEITUNG.txt").read_text(encoding="utf-8")
    (dest / "ANLEITUNG.txt").write_text(text, encoding="utf-8-sig", newline="\r\n")

def main():
    target = Path(sys.argv[1]).resolve()
    load = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else None
    wasm = load / "busytex" if load and (load / "busytex").is_dir() else None
    target.mkdir(parents=True, exist_ok=True)
    jobs = [("Ultraleaf-Test-Mac", mac, (wasm,))]
    if load:
        jobs.append(("Ultraleaf-Test-Windows", windows, (load, wasm)))
    for name, build, args in jobs:
        dest = target / name
        if dest.exists():
            sys.exit(f"{dest} gibt es schon, bitte einen leeren Zielordner nehmen")
        dest.mkdir()
        build(dest, *args)
        print(name, round(sum(f.stat().st_size for f in dest.rglob("*") if f.is_file() and not f.is_symlink()) / 1e6), "MB")

if __name__ == "__main__":
    main()
