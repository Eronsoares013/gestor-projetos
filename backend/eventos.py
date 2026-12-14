"""Server-Sent Events: corretor de mensagens em memória.

`publicar` pode ser chamado de qualquer thread (as rotas de escrita rodam no
pool de threads do FastAPI); a entrega usa call_soon_threadsafe no loop de
cada assinante.
"""
from __future__ import annotations

import asyncio
import itertools
import threading
from datetime import datetime


class Corretor:
    def __init__(self) -> None:
        self._assinantes: set[tuple[asyncio.AbstractEventLoop, asyncio.Queue]] = set()
        self._trava = threading.Lock()
        self._seq = itertools.count(1)
        self.ouvintes: list = []          # funções chamadas a cada evento publicado (ex.: sincronização)

    def assinar(self) -> asyncio.Queue:
        fila: asyncio.Queue = asyncio.Queue(maxsize=200)
        with self._trava:
            self._assinantes.add((asyncio.get_running_loop(), fila))
        return fila

    def cancelar(self, fila: asyncio.Queue) -> None:
        with self._trava:
            self._assinantes = {a for a in self._assinantes if a[1] is not fila}

    @property
    def total(self) -> int:
        return len(self._assinantes)

    @staticmethod
    def _colocar(fila: asyncio.Queue, msg: dict) -> None:
        try:
            fila.put_nowait(msg)
        except asyncio.QueueFull:
            pass  # cliente lento: ele recarrega tudo no próximo evento

    def publicar(self, tipo: str, **dados) -> dict:
        msg = {
            "id": next(self._seq),
            "tipo": tipo,
            "quando": datetime.now().isoformat(timespec="seconds"),
            **dados,
        }
        for f in list(self.ouvintes):
            try:
                f(msg)
            except Exception:
                pass
        with self._trava:
            alvos = list(self._assinantes)
        for loop, fila in alvos:
            try:
                loop.call_soon_threadsafe(self._colocar, fila, msg)
            except RuntimeError:
                pass  # loop já fechado
        return msg


corretor = Corretor()
publicar = corretor.publicar
