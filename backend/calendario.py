"""Calendário de dias úteis definido pelo usuário.

Um dia tem trabalho quando: (1) há uma exceção para a data (folga ou dia
trabalhado, que sempre vence) ou, sem exceção, (2) o dia da semana está entre
os dias de trabalho configurados (padrão: segunda a sexta).

Todo o agendamento trabalha com *índices de dia útil* (inteiros), o que
torna a aritmética de datas trivial e correta: somar N dias úteis é somar N
ao índice. Só convertemos de/para datas nas bordas (banco e API).
"""
from __future__ import annotations

import bisect
from datetime import date, timedelta
from functools import lru_cache
from typing import Iterable


class Calendario:
    INICIO = date(2015, 1, 1)
    FIM = date(2075, 12, 31)

    def __init__(self, dias_semana: Iterable[int] = (0, 1, 2, 3, 4),
                 excecoes: dict[date, bool] | None = None):
        """dias_semana: 0=segunda … 6=domingo. excecoes: data -> True (trabalha) / False (folga)."""
        self.dias_semana = frozenset(dias_semana)
        if not self.dias_semana:
            raise ValueError("Marque ao menos um dia da semana como dia de trabalho.")
        self.excecoes = dict(excecoes or {})
        self._dias: list[date] = []
        d = self.INICIO
        um = timedelta(days=1)
        while d <= self.FIM:
            if self.eh_util(d):
                self._dias.append(d)
            d += um

    # ---- fábrica com cache (o calendário só muda quando o usuário o altera)
    @staticmethod
    @lru_cache(maxsize=8)
    def obter(dias_semana: tuple[int, ...] = (0, 1, 2, 3, 4),
              excecoes: tuple[tuple[str, bool], ...] = ()) -> "Calendario":
        return Calendario(dias_semana, {date.fromisoformat(d): bool(u) for d, u in excecoes})

    # ---- conversões
    def _checar(self, d: date) -> None:
        if not (self.INICIO <= d <= self.FIM):
            raise ValueError(
                f"Data fora do intervalo suportado ({self.INICIO:%d/%m/%Y} a {self.FIM:%d/%m/%Y})."
            )

    def eh_util(self, d: date) -> bool:
        if d in self.excecoes:
            return self.excecoes[d]
        return d.weekday() in self.dias_semana

    def indice(self, d: date) -> int:
        """Índice do primeiro dia útil em ou depois de `d`."""
        self._checar(d)
        return bisect.bisect_left(self._dias, d)

    def indice_anterior(self, d: date) -> int:
        """Índice do último dia útil em ou antes de `d`."""
        self._checar(d)
        return max(0, bisect.bisect_right(self._dias, d) - 1)

    def data(self, i: int) -> date:
        if i < 0 or i >= len(self._dias):
            raise ValueError("Índice de dia útil fora do calendário.")
        return self._dias[i]

    def util_a_partir(self, d: date) -> date:
        return self.data(self.indice(d))

    def dias_uteis_entre(self, inicio: date, fim: date) -> int:
        """Quantidade de dias úteis de `inicio` a `fim`, inclusive (mín. 1)."""
        if fim < inicio:
            raise ValueError("A data fim não pode ser anterior à data de início.")
        return max(1, self.indice_anterior(fim) - self.indice(inicio) + 1)

    def fim_por_duracao(self, inicio: date, duracao: int) -> date:
        return self.data(self.indice(inicio) + max(1, duracao) - 1)
