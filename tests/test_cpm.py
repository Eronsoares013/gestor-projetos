"""Testes da lógica pura: calendário de dias úteis e CPM."""
from datetime import date

import pytest

from backend import cpm
from backend.calendario import Calendario


@pytest.fixture
def cal():
    return Calendario.obter()


def T(id, dur=1, S=0, pai=None, proj=1, marco=False, pct=0):
    return dict(id=id, pai_id=pai, projeto_id=proj, S=S, dur=dur, marco=marco, percentual=pct)


# ---------------------------------------------------------------- calendário
def test_fim_de_semana_e_duracao(cal):
    sex = date(2026, 9, 25)  # sexta
    assert cal.fim_por_duracao(sex, 1) == sex
    assert cal.fim_por_duracao(sex, 2) == date(2026, 9, 28)  # pula o fim de semana
    assert cal.fim_por_duracao(date(2026, 9, 26), 1) == date(2026, 9, 28)  # sábado rola p/ segunda
    assert cal.dias_uteis_entre(date(2026, 9, 21), date(2026, 9, 25)) == 5
    assert cal.dias_uteis_entre(date(2026, 9, 25), date(2026, 9, 28)) == 2


def test_folga_avulsa_nao_conta():
    c = Calendario.obter((0, 1, 2, 3, 4), (("2026-09-28", False),))
    assert c.fim_por_duracao(date(2026, 9, 25), 2) == date(2026, 9, 29)
    assert not c.eh_util(date(2026, 9, 28))


def test_sabado_trabalhado_avulso_e_semana_com_sabado():
    c = Calendario.obter((0, 1, 2, 3, 4), (("2026-09-26", True),))       # só este sábado trabalha
    assert c.fim_por_duracao(date(2026, 9, 25), 2) == date(2026, 9, 26)
    assert c.fim_por_duracao(date(2026, 9, 26), 2) == date(2026, 9, 28)   # domingo segue folga
    c6 = Calendario.obter((0, 1, 2, 3, 4, 5))                             # semana de 6 dias
    assert c6.fim_por_duracao(date(2026, 9, 25), 3) == date(2026, 9, 28)
    assert c6.dias_uteis_entre(date(2026, 9, 21), date(2026, 9, 26)) == 6


def test_excecao_vence_a_semana():
    c = Calendario.obter((0, 1, 2, 3, 4, 5, 6), (("2026-09-27", False),))  # 7 dias, mas domingo 27 de folga
    assert c.fim_por_duracao(date(2026, 9, 26), 2) == date(2026, 9, 28)


def test_semana_vazia_e_recusada():
    with pytest.raises(ValueError):
        Calendario.obter(())


# ---------------------------------------------------------------- CPM
def test_cadeia_simples_empurra_sucessora():
    # A(3d) -> B(2d); B começa "cedo demais" (S=0) e deve ir para depois de A
    r = cpm.agendar([T(1, 3), T(2, 2, S=0)], [(1, 2, 0)])
    assert (r[1]["ia"], r[1]["ib"]) == (0, 2)
    assert (r[2]["ia"], r[2]["ib"]) == (3, 4)


def test_nao_puxa_para_tras_a_menos_que_compacte():
    tarefas = [T(1, 2), T(2, 2, S=10)]
    r = cpm.agendar(tarefas, [(1, 2, 0)])
    assert r[2]["ia"] == 10
    r = cpm.agendar(tarefas, [(1, 2, 0)], compactar=True)
    assert r[2]["ia"] == 2


def test_lag_positivo_e_negativo():
    assert cpm.agendar([T(1, 2), T(2, 1)], [(1, 2, 3)])[2]["ia"] == 5
    assert cpm.agendar([T(1, 4), T(2, 1)], [(1, 2, -2)], )[2]["ia"] == 2


def test_caminho_critico_e_folga():
    #  1(2) -> 2(5) -> 4(1)
    #  1(2) -> 3(2) -> 4(1)     => 3 tem folga de 3
    ts = [T(1, 2), T(2, 5), T(3, 2), T(4, 1)]
    r = cpm.agendar(ts, [(1, 2, 0), (1, 3, 0), (2, 4, 0), (3, 4, 0)])
    assert cpm.caminho_critico(r, ts) == [1, 2, 4]
    assert r[3]["folga"] == 3 and not r[3]["critica"]
    assert r[2]["folga"] == 0 and r[4]["folga"] == 0


def test_tarefa_concluida_nao_e_critica():
    ts = [T(1, 2, pct=100), T(2, 2)]
    r = cpm.agendar(ts, [(1, 2, 0)])
    assert r[1]["folga"] == 0 and not r[1]["critica"] and r[2]["critica"]


def test_marco_fica_no_dia_do_termino_da_predecessora():
    ts = [T(1, 3), T(2, 0, marco=True), T(3, 2)]
    r = cpm.agendar(ts, [(1, 2, 0), (2, 3, 0)])
    assert r[2]["ia"] == r[2]["ib"] == 2       # mesmo dia do fim de A (índice 2)
    assert r[3]["ia"] == 3                     # a próxima tarefa começa no dia seguinte


def test_resumo_consolida_datas_e_percentual():
    ts = [T(10), T(11, 4, pai=10, pct=100), T(12, 6, S=4, pai=10, pct=0)]
    r = cpm.agendar(ts, [])
    assert r[10]["resumo"] and (r[10]["ia"], r[10]["ib"]) == (0, 9)
    assert r[10]["percentual"] == 40           # média ponderada pela duração: (4*100)/10


def test_ciclo_e_detectado():
    with pytest.raises(cpm.CicloDependencias):
        cpm.agendar([T(1), T(2), T(3)], [(1, 2, 0), (2, 3, 0), (3, 1, 0)])
    assert cpm.cria_ciclo([(1, 2, 0), (2, 3, 0)], 3, 1)
    assert not cpm.cria_ciclo([(1, 2, 0), (2, 3, 0)], 1, 3)
    assert cpm.cria_ciclo([], 5, 5)


def test_projetos_independentes_tem_caminhos_criticos_proprios():
    ts = [T(1, 10, proj=1), T(2, 1, proj=2)]
    r = cpm.agendar(ts, [])
    assert r[1]["critica"] and r[2]["critica"]  # cada projeto termina na própria data
