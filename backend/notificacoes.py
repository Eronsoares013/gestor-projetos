"""Notificações (preparado — ainda não envia nada).

`tarefas_a_notificar` já entrega a lista de tarefas atrasadas/próximas do
vencimento (a mesma usada pelos alertas da tela). Para ativar e-mail ou
Telegram, implemente `enviar_email` / `enviar_telegram` e chame
`notificar()` de um agendador (ex.: a rotina periódica em main.py).
"""
from __future__ import annotations

from . import servico


def tarefas_a_notificar(conn, dias_alerta: int = 3) -> dict:
    return servico.verificar_atrasos(conn, dias_alerta=dias_alerta)


def enviar_email(destino: str, assunto: str, corpo: str) -> None:  # pragma: no cover
    raise NotImplementedError("Configure SMTP aqui (smtplib) para ativar notificações por e-mail.")


def enviar_telegram(chat_id: str, texto: str) -> None:  # pragma: no cover
    raise NotImplementedError("Chame a Bot API do Telegram (sendMessage) aqui.")


def montar_mensagem(alertas: dict) -> str:
    linhas = []
    for t in alertas["atrasadas"]:
        linhas.append(f"ATRASADA ({t['atraso_dias']}d): {t['projeto']} › {t['nome']} — {t['responsavel'] or 'sem responsável'}")
    for t in alertas["vencendo"]:
        linhas.append(f"Vence em {t['dias_restantes']}d: {t['projeto']} › {t['nome']}")
    return "\n".join(linhas) or "Sem pendências."
