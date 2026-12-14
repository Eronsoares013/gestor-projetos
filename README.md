# Gestor de Projetos e Tarefas

Plataforma local de gestão de projetos inspirada no MS Project: Gantt interativo, dependências, caminho crítico, recursos, Kanban, dashboard e histórico. Backend FastAPI + SQLite (arquivo único); frontend em HTML/CSS/JS puro; atualização em tempo real por SSE.

## Como iniciar

- **Windows:** dê dois cliques em `iniciar_console.bat` (cria o ambiente virtual e instala as dependências na primeira vez; abre o navegador em `http://localhost:8765`).
- **Linux/macOS:** `./iniciar_console.sh`
- Manualmente: `pip install -r requirements.txt` e `python -m backend.main` (opções: `--porta 9000`, `--host 0.0.0.0` para acessar de outros PCs da rede, `--sem-navegador`).

Na primeira abertura, use **Carregar dados de exemplo** (ou, no Dashboard, **Carregar exemplo de obras**) para conhecer o sistema. O exemplo são três obras de montagem de transformador (Alfa, Beta e a SE de Codó – MA) que dividem **uma equipe e um caminhão munck**: Alfa e Beta pedem o caminhão e a equipe nos mesmos dias, o que aparece como conflito na aba *Recursos*. Os dados ficam em `dados/gestor.db` (copie esse arquivo para fazer backup; `GESTOR_DB=/caminho/x.db` muda o local).

## Acessar de outros aparelhos com Tailscale (celular, notebook, equipe em campo)

O sistema abre só neste computador por padrão. Duas formas de liberar pela sua tailnet (o Tailscale que você já usa; use a porta 8765, então não conflita com o outro projeto):

1. **`iniciar_tailscale.bat`** — sobe o sistema ouvindo apenas no IP Tailscale desta máquina (`100.x.y.z`); a rede local/Wi-Fi não enxerga. Nos outros aparelhos: `http://100.x.y.z:8765` (o endereço aparece na janela).
2. **`tailscale serve`** (com HTTPS e nome MagicDNS): rode o sistema normalmente (`iniciar_console.bat`) e, no PowerShell, `tailscale serve --bg --https=8443 localhost:8765`. Acesse `https://NOME-DA-MAQUINA.SUA-TAILNET.ts.net:8443`. **Use `--https=8443`** e rode antes `tailscale serve status`: sem isso o comando pode sobrescrever o que o outro projeto já publica na porta 443. Para desligar: `tailscale serve --https=8443 localhost:8765 off`.

O sistema **não tem senha**: quem entrar na sua tailnet consegue ver e editar tudo. Restrinja no painel do Tailscale (ACLs) quem acessa esta máquina/porta. Cada pessoa informa o nome no canto superior direito, e o histórico registra quem alterou. O computador precisa estar ligado e com o programa aberto; se o Windows perguntar, permita o Python na rede privada.

## Programa .exe, aplicativo Android e sincronização pelo Google Drive

Veja o passo a passo em **`GUIA_APK_E_EXE.md`**. Resumo: o GitHub (workflow em `.github/workflows/construir.yml`) gera o `GestorProjetos.exe` (PyInstaller, `construir_exe.py`) e o APK (`mobile/`: o mesmo front-end + o motor reescrito em JavaScript/sql.js, empacotado com Capacitor, funciona offline). Os dois sincronizam por um arquivo JSON numa pasta do seu Drive (`drive.file`): ao abrir se atualizam; depois de cada alteração enviam; se os dois mudarem, o app pergunta qual versão manter (nada é sobrescrito sozinho). Código: `backend/sincronizacao.py` (computador) e `mobile/src/sync.js` (celular). API: `/api/sync/*`.

## Estrutura

```
iniciar_console.bat / .sh   inicia tudo e abre o navegador
iniciar_tailscale.bat / .sh  idem, acessível pela rede Tailscale
backend/
  calendario.py   dias de trabalho definidos pelo usuário (semana + exceções) → índices inteiros
  cpm.py          agendamento, dependências, caminho crítico (lógica pura)
  servico.py      regras de negócio: criar_projeto, criar_tarefa, atualizar_progresso,
                  calcular_caminho_critico, verificar_atrasos, recursos, histórico…
  db.py           esquema SQLite e transações
  eventos.py      corretor SSE
  exportacao.py   Excel, PDF e XML do MS Project (experimental)
  importacao.py   importa o Excel exportado e o XML do MS Project
  notificacoes.py gancho pronto para e-mail/Telegram (não envia nada ainda)
  demo.py         dados de exemplo
  main.py         API REST + SSE + arquivos estáticos
frontend/         index.html · app.js · styles.css
tests/            pytest (42 testes (Python) + testes JS do celular: calendário, datas, CPM, API)
```

## Regras de cálculo (leia antes de confiar nas datas)

- **Calendário de trabalho (você decide):** na aba *Recursos* você marca quais dias da semana têm trabalho (padrão seg–sex; ligue sábado e/ou domingo se trabalham) e cadastra exceções por data — *Folga/feriado* em dia útil ou *Dia trabalhado* em sábado/domingo. A exceção vale mais que a semana. Durações e defasagens contam só dias de trabalho; uma tarefa que começaria num dia de folga é empurrada para o próximo dia de trabalho. Toda mudança recalcula todos os cronogramas, e os dias sem trabalho aparecem sombreados no Gantt.
- **Dependências:** fim-para-início (FS) com defasagem opcional (dias úteis; negativa antecipa). A sucessora **nunca começa antes** do término das predecessoras: se a predecessora atrasar, as dependentes são empurradas automaticamente; se ela adiantar, as dependentes **não** voltam sozinhas (equivale a “iniciar não antes de”). Use **Compactar (ASAP)** no Gantt para puxá-las para o mais cedo possível.
- **Marco:** duração 0, ocorre no fim do dia; o que vem depois começa no dia útil seguinte.
- **Tarefa-resumo (WBS/EDT):** quem tem subtarefas tem datas e % calculados (média ponderada pela duração) e não aceita dependências próprias — ligue as subtarefas. Dependências só entre tarefas do mesmo projeto; ciclos são recusados (HTTP 409).
- **Caminho crítico:** passada para frente e para trás por projeto; crítica = folga 0 e ainda não concluída. Aparece com contorno laranja/“CR”.
- **Atraso:** `data fim < hoje` e `% < 100` → status *atrasado* (calculado na hora; vira alerta 🔔 e evento SSE na virada do dia). Projeto fica *atrasado* se tiver tarefa vencida ou fim calculado após o fim previsto.
- **Recursos compartilhados entre obras:** cadastre pessoas, equipes e **equipamentos** (caminhão, guindaste…) com a capacidade em % (caminhão = 100%: só está em uma obra por vez; equipe de 2 pessoas = 200%). A aba *Recursos* mostra a **agenda dia a dia**: uma letra por obra indica onde o recurso está, e a célula fica vermelha quando ele é pedido por duas obras no mesmo dia. Para resolver, arraste a tarefa no Gantt **ou** use **Resolver conflitos…** (aba Recursos): o sistema simula e mostra o antes/depois; a obra que começa primeiro mantém as datas, as tarefas da obra seguinte esperam o recurso ficar livre (tarefas já iniciadas não mudam; dependentes vão em cascata) e só grava se você clicar em *Aplicar mudanças*. API: `POST /api/recursos/nivelar[?aplicar=true]`.
- **Sobrecarga:** soma das alocações (%) por dia útil acima da capacidade do recurso. Sem alocação explícita, o **responsável** conta como 100%.
- **Histórico:** cada alteração grava quem (nome informado no canto superior direito, enviado no cabeçalho `X-Usuario`), o quê, de/para e quando; reagendamentos automáticos aparecem como “sistema (dependência)”.

## API (resumo)

`GET/POST /api/projetos` · `PATCH/DELETE /api/projetos/{id}` · `GET /api/projetos/{id}/caminho-critico` · `POST /api/projetos/{id}/compactar`
`GET/POST /api/tarefas` · `PATCH/DELETE /api/tarefas/{id}` · `PUT /api/tarefas/{id}/progresso` · `POST /api/tarefas/{id}/mover` · `GET /api/tarefas/{id}/historico`
`GET /api/gantt-data` · `GET /api/dashboard` · `GET /api/alertas` · `GET /api/historico`
`/api/recursos` (+ `/agenda`, `POST /nivelar`) · `/api/calendario` (+ `PUT /semana`, `POST/DELETE /excecoes`) · `POST /api/importar` (corpo = arquivo .xlsx/.xml; nome em `X-Nome-Arquivo`) · `POST /api/demo` · `GET /api/exportar/{xlsx|pdf|xml}?projeto_id=` · `GET /api/eventos` (SSE)
Documentação interativa em `http://localhost:8765/docs`.

## Testes

`pip install pytest httpx` e `python -m pytest`.

## Preparado para o futuro

- **MS Project:** a exportação XML (MSPDI) já existe, mas é experimental — confirme a abertura no seu Project. **Importar** (botão no topo): lê o `.xlsx` exportado por aqui e o `.xml` do MS Project (*Arquivo > Salvar como > XML*). Sempre cria projetos NOVOS (se o nome existir, acrescenta “(importado)”).
  - **Excel (ida e volta fiel):** projeto (cliente, responsável, início, fim previsto), hierarquia/EDT, datas, duração, %, prioridade, responsável, observações, marcos, dependências com defasagem, recursos e alocações, e o histórico de alterações com autor e hora originais (mais uma linha “importação”). O calendário de trabalho (dias da semana e feriados) só é aplicado se esta instalação ainda não tiver projetos; caso contrário o sistema avisa que é diferente e não mexe nos outros projetos.
  - **XML do MS Project:** tarefas, hierarquia, datas, %, prioridade, notas, dependências, recursos e alocações; o responsável da tarefa vai no campo Texto1. Ligações que não são fim-início viram fim-início (com aviso). Não leva calendário nem histórico. Formato experimental: confirme a abertura no seu MS Project.
  - Não importa PDF (só leitura) nem `.mpp`.
- **Notificações:** `notificacoes.tarefas_a_notificar()` já lista atrasadas e as que vencem em breve; falta implementar `enviar_email`/`enviar_telegram` e chamá-las de um agendador.
- **Vários usuários:** hoje há identificação simples por nome (sem senha) e o histórico já registra o autor. Para login de verdade, valide o usuário em `usuario_da()` (main.py). Sem autenticação, use `--host 0.0.0.0` só em rede confiável.
