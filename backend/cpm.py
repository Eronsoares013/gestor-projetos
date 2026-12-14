"""Agendamento e Caminho Crítico (CPM) — lógica pura, sem banco nem datas.

Modelo de tempo: *fronteiras* em dias úteis (inteiros).
  - Tarefa normal com início no dia útil de índice i e duração d:
        S = i         (início do dia i)
        F = i + d     (fim do dia i+d-1)
  - Marco (duração 0) no dia útil de índice i:
        S = F = i + 1 (fim do dia i)
  - Dependência FS com defasagem `lag` (dias úteis):  S_suc >= F_pred + lag

Regras:
  * Agendamento "empurra" (push-only): uma tarefa nunca começa antes da
    própria data definida pelo usuário nem antes do término das predecessoras
    (equivale a "iniciar não antes de" do MS Project). Use `compactar=True`
    para puxar sucessoras para o mais cedo possível (ASAP).
  * Tarefas-resumo (com filhas) não têm dependências: suas datas e % são
    consolidadas das folhas.
  * Folga = LS - S. Crítica = folga <= 0 e ainda não concluída.
"""
from __future__ import annotations

from collections import defaultdict, deque
from typing import Iterable


class CicloDependencias(ValueError):
    def __init__(self, ids):
        self.ids = list(ids)
        super().__init__(
            "As dependências formam um ciclo (tarefas: %s)." % ", ".join(map(str, self.ids))
        )


def cria_ciclo(deps: Iterable[tuple], pred: int, suc: int) -> bool:
    """True se adicionar a aresta pred -> suc criar um ciclo."""
    if pred == suc:
        return True
    adj = defaultdict(list)
    for p, s, *_ in deps:
        adj[p].append(s)
    pilha, visto = [suc], set()
    while pilha:
        n = pilha.pop()
        if n == pred:
            return True
        if n in visto:
            continue
        visto.add(n)
        pilha.extend(adj[n])
    return False


def agendar(tarefas: list[dict], deps: list[tuple], compactar: bool = False) -> dict[int, dict]:
    """Calcula datas (em índices), consolida resumos e obtém o caminho crítico.

    tarefas: dicts com id, pai_id, projeto_id, S (int), dur (int), marco (bool),
             percentual (0..100)
    deps:    tuplas (pred_id, suc_id, lag)
    retorna: id -> dict(ia, ib, S, F, dur, percentual, folga, critica, resumo)
             ia/ib = índices do primeiro/último dia ocupado.
    """
    por_id = {t["id"]: t for t in tarefas}
    filhos: dict[int, list[int]] = defaultdict(list)
    for t in tarefas:
        if t["pai_id"] in por_id:
            filhos[t["pai_id"]].append(t["id"])
    folhas = [t["id"] for t in tarefas if t["id"] not in filhos]
    eh_folha = set(folhas)

    preds: dict[int, list] = defaultdict(list)
    sucs: dict[int, list] = defaultdict(list)
    for p, s, lag in deps:
        if p in eh_folha and s in eh_folha and p != s:
            preds[s].append((p, lag))
            sucs[p].append((s, lag))

    # ---- ordenação topológica (Kahn), determinística
    grau = {i: len(preds[i]) for i in folhas}
    fila = deque(sorted(i for i in folhas if grau[i] == 0))
    ordem: list[int] = []
    while fila:
        n = fila.popleft()
        ordem.append(n)
        for s, _ in sorted(sucs[n]):
            grau[s] -= 1
            if grau[s] == 0:
                fila.append(s)
    if len(ordem) != len(folhas):
        raise CicloDependencias(sorted(eh_folha - set(ordem)))

    # ---- passo para frente
    S: dict[int, int] = {}
    F: dict[int, int] = {}
    dur: dict[int, int] = {}
    for i in ordem:
        t = por_id[i]
        d = 0 if t["marco"] else max(1, int(t["dur"]))
        if compactar and preds[i]:
            s = max(F[p] + lag for p, lag in preds[i])
        else:
            s = t["S"]
            for p, lag in preds[i]:
                s = max(s, F[p] + lag)
        S[i], F[i], dur[i] = s, s + d, d

    # ---- passo para trás (por projeto)
    fim_proj: dict[int, int] = defaultdict(int)
    for i in folhas:
        fim_proj[por_id[i]["projeto_id"]] = max(fim_proj[por_id[i]["projeto_id"]], F[i])
    LS: dict[int, int] = {}
    folga: dict[int, int] = {}
    for i in reversed(ordem):
        lf = fim_proj[por_id[i]["projeto_id"]]
        for s, lag in sucs[i]:
            lf = min(lf, LS[s] - lag)
        LS[i] = lf - dur[i]
        folga[i] = LS[i] - S[i]

    res: dict[int, dict] = {}
    for i in folhas:
        t = por_id[i]
        marco = dur[i] == 0
        ia = S[i] - 1 if marco else S[i]
        ib = S[i] - 1 if marco else F[i] - 1
        pct = int(t["percentual"])
        res[i] = dict(
            ia=ia, ib=ib, S=S[i], F=F[i], dur=dur[i], percentual=pct,
            folga=folga[i], critica=(folga[i] <= 0 and pct < 100), resumo=False,
        )

    # ---- consolidação das tarefas-resumo (de baixo para cima)
    profundidade: dict[int, int] = {}

    def prof(i: int) -> int:
        if i not in profundidade:
            p = por_id[i]["pai_id"]
            profundidade[i] = 0 if p not in por_id else prof(p) + 1
        return profundidade[i]

    memo_folhas: dict[int, list[int]] = {}

    def folhas_de(i: int) -> list[int]:
        if i in eh_folha:
            return [i]
        if i not in memo_folhas:
            memo_folhas[i] = [f for c in filhos[i] for f in folhas_de(c)]
        return memo_folhas[i]

    for i in sorted(filhos, key=prof, reverse=True):
        fl = folhas_de(i)
        ia = min(res[f]["ia"] for f in fl)
        ib = max(res[f]["ib"] for f in fl)
        pesos = [(res[f]["dur"], res[f]["percentual"]) for f in fl]
        soma = sum(p for p, _ in pesos)
        if soma > 0:
            pct = round(sum(p * v for p, v in pesos) / soma)
        else:
            pct = round(sum(v for _, v in pesos) / len(pesos))
        res[i] = dict(
            ia=ia, ib=ib, S=ia, F=ib + 1, dur=ib - ia + 1, percentual=pct,
            folga=min(res[f]["folga"] for f in fl),
            critica=any(res[f]["critica"] for f in fl), resumo=True,
        )
    return res


def caminho_critico(res: dict[int, dict], tarefas: list[dict]) -> list[int]:
    """Ids das tarefas críticas (folhas), ordenados por início."""
    ids = [i for i, r in res.items() if r["critica"] and not r["resumo"]]
    return sorted(ids, key=lambda i: (res[i]["ia"], res[i]["ib"], i))
