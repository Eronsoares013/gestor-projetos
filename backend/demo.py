"""Exemplo: três obras de montagem de transformador (Alfa, Beta e a SE de Codó – MA) que disputam a mesma equipe
e o mesmo caminhão (munck), que se desloca de uma obra para outra.

O cronograma é montado em torno da semana atual. Propositalmente, as obras
Alfa e Beta pedem o caminhão e a equipe nos mesmos dias (conflito visível na
aba Recursos); a terceira obra (Codó – MA) fica depois, sem conflito.
"""
from __future__ import annotations

from datetime import date, timedelta

from . import servico as s

EQUIPE, CAMINHAO, ENG = "Equipe de Montagem", "Caminhão Munck", "Engenheiro responsável"

# (nome da tarefa, duração em dias de trabalho, responsável, [(recurso, % de dedicação)])
FASES = [
    ("1. Preparação da obra", [
        ("Mobilização e liberação de acesso", 1, ENG, [(ENG, 100)]),
        ("Conferência da base civil e da malha de aterramento", 1, ENG, [(ENG, 100), (EQUIPE, 50)]),
        ("Marco: obra liberada para montagem", 0, "", []),
    ]),
    ("2. Transporte e posicionamento", [
        ("Deslocar o caminhão munck até a obra", 1, "Operador do caminhão", [(CAMINHAO, 100)]),
        ("Descarga e posicionamento do transformador", 1, EQUIPE, [(CAMINHAO, 100), (EQUIPE, 100)]),
    ]),
    ("3. Montagem", [
        ("Montagem de buchas, TCs e acessórios", 3, EQUIPE, [(EQUIPE, 100)]),
        ("Içamento e instalação de radiadores e conservador", 2, EQUIPE, [(CAMINHAO, 100), (EQUIPE, 100)]),
        ("Tratamento e enchimento com óleo isolante", 2, EQUIPE, [(EQUIPE, 100)]),
    ]),
    ("4. Comissionamento", [
        ("Ensaios elétricos pós-montagem", 2, ENG, [(ENG, 100)]),
        ("Marco: transformador pronto para energização", 0, "", []),
    ]),
]

OBRAS = [  # (nome, cliente, dias de deslocamento do início a partir da segunda desta semana, progresso já feito)
    ("Demo · UFV Alfa — montagem do trafo TR-01", "Cliente Demo", 0, {0: 100, 1: 50}),
    ("Demo · UFV Beta — montagem do trafo TR-02", "Cliente Demo", 7, {}),
    ("N°89-2026_Montagem Completa_EQUATORIAL MARANHÃO_Codó - MA", "EQUATORIAL MARANHÃO", 21, {}),
]


def _segunda_desta_semana() -> date:
    hoje = s.hoje_padrao()
    seg = hoje - timedelta(days=hoje.weekday())
    return seg + timedelta(days=7) if hoje.weekday() >= 5 else seg


def carregar_demo(conn, usuario: str = "demo") -> int:
    if conn.execute("SELECT 1 FROM projetos WHERE nome IN (?,?,?)", tuple(o[0] for o in OBRAS)).fetchone():
        raise s.ErroNegocio("O exemplo já está carregado (projetos “Demo · …” e “N°89-2026…”). Exclua-os para carregar de novo.", 409)

    rec = {}
    for nome, tipo in ((EQUIPE, "equipe"), (CAMINHAO, "equipamento"), (ENG, "pessoa")):
        r = conn.execute("SELECT id FROM recursos WHERE nome=?", (nome,)).fetchone()
        rec[nome] = r["id"] if r else s.criar_recurso(conn, {"nome": nome, "tipo": tipo, "capacidade": 100})["id"]

    base = _segunda_desta_semana()
    primeiro = None
    for nome_obra, cliente, deslocamento, feito in OBRAS:
        inicio = base + timedelta(days=deslocamento)
        pid = s.criar_projeto(conn, {
            "nome": nome_obra, "cliente": cliente, "responsavel": ENG,
            "data_inicio": inicio.isoformat(),
        }, usuario)["id"]
        primeiro = primeiro or pid
        anterior, n = None, 0
        for fase, tarefas in FASES:
            fid = s.criar_tarefa(conn, {"projeto_id": pid, "nome": fase, "data_inicio": inicio.isoformat()}, usuario)["id"]
            for nome, dur, resp, alocs in tarefas:
                dados = {
                    "projeto_id": pid, "pai_id": fid, "nome": nome, "responsavel": resp,
                    "marco": dur == 0, "duracao": dur or None, "data_inicio": inicio.isoformat(),
                    "percentual": feito.get(n, 0), "alocacoes": [{"recurso_id": rec[r], "percentual": p} for r, p in alocs],
                }
                if anterior:
                    dados["predecessoras"] = [{"predecessora_id": anterior}]
                if dur == 0:
                    dados.pop("duracao")
                anterior = s.criar_tarefa(conn, dados, usuario)["id"]
                n += 1
        # fim previsto = fim calculado (o usuário ajusta depois)
        fim = conn.execute("SELECT MAX(data_fim) f FROM tarefas WHERE projeto_id=? AND resumo=0", (pid,)).fetchone()["f"]
        s.atualizar_projeto(conn, pid, {"data_fim_prevista": fim}, usuario)
    return primeiro
