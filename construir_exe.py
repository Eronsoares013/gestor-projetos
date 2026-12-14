"""Gera o programa de computador (um único arquivo) com o PyInstaller.

Windows:  python construir_exe.py      ->  dist\GestorProjetos.exe
(o mesmo script roda no GitHub Actions e no Linux/macOS, gerando o binário daquele sistema)
"""
import os
import sys
from pathlib import Path

import PyInstaller.__main__

raiz = Path(__file__).resolve().parent
sep = os.pathsep
PyInstaller.__main__.run([
    str(raiz / "gestor_app.py"),
    "--name", "GestorProjetos",
    "--onefile",
    "--noconfirm", "--clean",
    "--distpath", str(raiz / "dist"), "--workpath", str(raiz / "build"), "--specpath", str(raiz / "build"),
    "--add-data", f"{raiz / 'frontend'}{sep}frontend",
    "--collect-submodules", "uvicorn",
    "--collect-data", "reportlab",
    "--hidden-import", "backend.main",
    "--exclude-module", "tkinter",
])
print("\nPronto:", raiz / "dist" / ("GestorProjetos.exe" if sys.platform.startswith("win") else "GestorProjetos"))
