# Guia: programa do computador (.exe), aplicativo Android (APK) e sincronização pelo Google Drive

Tudo é gerado de graça pelo GitHub (você não instala Android Studio nem compila nada).
Faça uma vez; depois, cada vez que mudar o projeto, o GitHub gera novas versões.

## Parte 1 — Gerar o .exe e o APK no GitHub (uma vez, ~20 minutos)

1. Crie uma conta em <https://github.com> (se ainda não tiver) e instale o **GitHub Desktop**: <https://desktop.github.com>.
2. No GitHub Desktop: *File → New repository*. Nome: `gestor-projetos`. Em *Local path* escolha uma pasta vazia qualquer. Marque **Private** (repositório privado) e crie.
3. Copie **todo o conteúdo** da pasta `gestor_projetos` (backend, frontend, mobile, tests, `.github`, `construir_exe.py`, etc.) para dentro da pasta do repositório que o GitHub Desktop criou.
   *A pasta `.github` é oculta no Windows: no Explorador, aba Exibir → marque “Itens ocultos”.*
4. No GitHub Desktop aparecerão os arquivos. Escreva “primeira versão” em *Summary*, clique **Commit to main** e depois **Publish repository**.
5. No site do GitHub, abra o repositório → aba **Actions**. Se o GitHub perguntar, clique em *“I understand my workflows, go ahead and enable them”*. O processo começa sozinho (ou clique em *Construir programa… → Run workflow*).
   - Se a aba Actions estiver vazia, a pasta `.github` não subiu. Então: *Add file → Create new file*, nome `.github/workflows/construir.yml`, cole o conteúdo do arquivo `github_construir.yml.txt` e salve.
6. Espere uns 10 minutos até os dois itens ficarem verdes ✔. Clique no resultado e, no fim da página, em **Artifacts**, baixe:
   - **GestorProjetos-Windows** → contém `GestorProjetos.exe` (programa do computador);
   - **GestorProjetos-Android** → contém `app-debug.apk` (aplicativo do celular).
   (Se algum item ficar vermelho ✘, abra-o, copie as últimas linhas do erro e me envie.)

## Parte 2 — Instalar

- **Computador:** coloque `GestorProjetos.exe` numa pasta sua (ex.: `C:\Gestor`) e dê dois cliques. Abre uma janela preta (deixe aberta) e o navegador em `http://localhost:8765`. Os dados ficam na pasta `dados` ao lado do .exe. O Windows pode avisar “SmartScreen”: *Mais informações → Executar assim mesmo* (o programa não é assinado digitalmente).
  Para trazer seus dados atuais: copie o arquivo `dados\gestor.db` do programa antigo para a pasta `dados` ao lado do .exe (com o programa fechado).
- **Celular Android:** envie o `app-debug.apk` para o celular (Drive, e-mail ou cabo), toque nele e permita *“instalar apps desconhecidos”* para o app que você usou para abrir. Se o Google Play Protect avisar “app não verificado”, escolha *Instalar mesmo assim* (o APK é seu, gerado no seu GitHub). O ícone se chama **Gestor de Projetos**.

## Parte 3 — Preparar o Google Drive (uma vez, ~10 minutos)

O app guarda uma cópia dos dados numa pasta chamada **Gestor de Projetos** no seu Drive (só o app enxerga essa pasta; ele não vê seus outros arquivos).

1. Entre em <https://console.cloud.google.com> com a sua conta Google. No alto, *Selecionar projeto → Novo projeto*, nome “Gestor de Projetos”, crie.
2. Menu ☰ → **APIs e serviços → Biblioteca** → pesquise **Google Drive API** → **Ativar**.
3. Menu ☰ → **APIs e serviços → Tela de consentimento OAuth** (ou “Google Auth Platform”):
   - Tipo de usuário: **Externo**. Nome do app: “Gestor de Projetos”; e-mail de suporte e de contato: o seu.
   - Em *Escopos* (Acesso a dados), adicione `.../auth/drive.file`.
   - **Importante:** no fim, clique em **Publicar app** (status “Em produção”). Se ficar em “Teste”, o Google desconecta o app a cada 7 dias. Com esse escopo não é preciso verificação do Google.
4. Menu ☰ → **APIs e serviços → Credenciais → Criar credenciais → ID do cliente OAuth**. Tipo de aplicativo: **“TVs e dispositivos de entrada limitada”** (precisa ser este). Dê um nome e crie.
5. Copie o **ID do cliente** e o **Segredo do cliente** (guarde-os; você usará os mesmos nos dois aparelhos).

## Parte 4 — Conectar cada aparelho (computador e celular)

1. No app, clique em **☁ Sincronizar**.
2. Cole o **ID do cliente** e o **Segredo do cliente** e clique **Conectar ao Google**.
3. Aparece um código (ex.: `ABCD-EFGH`) e um endereço. Abra o endereço em qualquer navegador, digite o código, entre na sua conta e autorize. O app detecta sozinho.
4. Pronto. A partir daí:
   - **Ao abrir**, o app lê o Drive e se atualiza se houver novidades;
   - **A cada alteração**, envia ao Drive em poucos segundos;
   - o computador também confere o Drive a cada 2 minutos enquanto está aberto.

### Se os dois tiverem alterações (conflito)
Se você mexer no celular e no computador sem sincronizar entre uma coisa e outra, o app **não sobrescreve nada sozinho**: o botão fica “⚠ Conflito” e você escolhe **Usar a do Drive** (descarta o que mudou neste aparelho) ou **Usar a deste aparelho** (substitui o Drive). Dica: abra o app, espere “Sincronizado” e só então edite.

### Limites desta versão
- O celular funciona offline; sincroniza quando houver internet.
- No celular **não há** Exportar (Excel/PDF/XML) nem Importar: faça isso no computador (o que você importar lá chega ao celular pela sincronização).
- A sincronização é do banco inteiro (uma versão por vez), não campo a campo — por isso o aviso de conflito.
- O modo “Pasta do computador” (Google Drive para computador) liga dois PCs, mas **o celular não enxerga** esse arquivo; para celular use o modo Google Drive.
- O APK é de teste (“debug”), serve para uso próprio. Para publicar na Play Store seria preciso assiná-lo.

## Links de download (um app oferece o outro)

Depois que o GitHub terminar de construir, ele publica uma **Release** com `GestorProjetos.exe` e `GestorProjetos.apk`
(aba *Releases* do repositório). Nessa mesma execução ele grava o arquivo `links.json` dentro dos dois aplicativos:
- no **programa do computador** aparece o botão "📱 App do celular" (e, em ☁ Sincronizar, o link do APK);
- no **APK** aparece, em ☁ Sincronizar, o botão para baixar o `GestorProjetos.exe`.

Para os links abrirem sem login, deixe o repositório **público** (os dados do seu projeto ficam só no seu PC/Drive, não no repositório).

## Jornada (horas por dia) e modelo de projeto

- **Recursos → Calendário de trabalho → Jornada:** informe as horas de cada dia da semana (0 = sem trabalho). Ex.: Seg–Sex 8 h e Sáb 4 h; para a escala 6x1, Seg–Sáb com horas e Dom 0. Cada tarefa passa a mostrar as **horas previstas** (soma da jornada dos dias dela). Feriados e dias extras continuam em *Exceções por data*.
- **Duplicar projeto:** em *Editar projeto* → **⧉ Duplicar**. Copia tarefas, dependências e recursos com o andamento zerado e desloca as datas para o novo início. Serve de modelo (ex.: montagem de transformador).
