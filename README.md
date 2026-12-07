# NTVS Car

Aplicativo (PWA) para a equipe de **enfermagem do Núcleo Técnico de Vigilância em Saúde (NTVS)** pedir um motorista, e para os **motoristas** e a **administração** acompanharem cada corrida.

> Realização **GAT-06 · PET-Saúde**

## O que faz

| Perfil | Pode |
|---|---|
| **Enfermagem** | Entrar com login próprio · ver o mapa com *"Aonde você gostaria de ir hoje?"* · escolher o destino (ou tocar em **NTVS**, o local pré-estabelecido) · informar/ajustar a localização atual · pedir motorista · acompanhar o carro no mapa · cancelar · ver o histórico |
| **Motorista** | Ficar **disponível / indisponível** · ao ficar disponível e **permitir a localização**, ela é enviada ao NTVS · receber a oferta (com contagem regressiva), **aceitar ou recusar** · iniciar a corrida · ver **Concluir corrida** somente ao chegar ao destino |
| **Administração** | Cadastrar **enfermeiros, motoristas e outros administradores** · redefinir senha / desativar · ver **todas as corridas** (filtros, detalhe com trajeto GPS, linha do tempo e ofertas) · exportar CSV · mapa ao vivo · definir o local do NTVS e as regras de despacho |

### Como o motorista é escolhido

1. A enfermagem pede a corrida → o sistema oferece ao **motorista elegível mais próximo** (disponível, com localização recente, sem corrida ou oferta em andamento).
2. O motorista tem `offer_timeout_sec` (30 s) para **aceitar**. Se **recusar** ou o tempo acabar, a oferta vai para o **próximo mais próximo** (ninguém recebe a mesma oferta duas vezes na mesma rodada).
3. Se ninguém aceitar dentro de `search_timeout_sec` (120 s), a enfermagem vê "Sem motorista agora" e pode **tentar de novo**.
4. O motorista pode **desistir** depois de aceitar: a corrida volta para a fila.

### Concluir corrida

O botão só aparece quando o motorista está a até `arrival_radius_m` (200 m) do destino. A regra também é **validada no servidor** (posição com no máximo 2 min). A administração pode concluir/cancelar manualmente quando o GPS falhar.

### Dados de locomoção

Cada corrida guarda o trajeto GPS do motorista (trecho até o embarque e trecho da viagem), a distância percorrida, o tempo até o aceite, a duração e todas as ofertas (quem recebeu, quem recusou, quem não respondeu). Tudo aparece para a administração.

## Por que PWA e não APK

- **Um código só** para Android e iPhone. Um APK não serve para iPhone; um app nativo para os dois exige duas lojas, contas de desenvolvedor e revisões.
- Instala pela tela inicial, abre em tela cheia, atualiza sozinho (sem loja) e tem **notificações push** (Android; iPhone com iOS 16.4+ **depois de instalado** na tela de início).
- Se um dia for preciso GPS com o app fechado, o caminho é empacotar esta mesma interface com **Capacitor** (APK/IPA) — ver "Limitações".

## Rodando no Cloudflare (recomendado para o celular)

O app inteiro roda na Cloudflare, **sem servidor para manter**: HTTPS automático, endereço `https://ntvs-car.<seu-usuario>.workers.dev` (ou domínio próprio) e instalação como app no Android pelo Chrome.

```
Celular ──► Worker ──► arquivos do app (HTML/JS/CSS/fontes/ícones, servidos direto da borda)
              └─ /api ─► Durable Object "NtvsHub": Express + SQLite + tempo real (SSE) + despacho
```

O app foi escrito para **um único processo com banco síncrono** (cada transição de corrida é atômica). Um único Durable Object com SQLite reproduz isso exatamente, então as regras são as mesmas do servidor Node. A expiração de ofertas ("30 s e passa ao próximo") usa o *alarm* do Durable Object, que acorda sozinho mesmo sem ninguém com o app aberto.

### Passo a passo

1. Crie uma conta gratuita em [cloudflare.com](https://dash.cloudflare.com/sign-up) e instale as dependências:

```bash
npm install
```

2. Entre na sua conta (abre o navegador para autorizar):

```bash
npx wrangler login
```

3. Publique (gera o app e envia para a Cloudflare; no fim aparece o endereço do site):

```bash
npm run deploy
```

4. Defina a senha do administrador (o comando pergunta o valor; ele não fica no repositório):

```bash
npx wrangler secret put ADMIN_PASSWORD
```

5. Abra o endereço no **Chrome do Android**, entre com `admin` e essa senha, vá em **Sistema → Local do NTVS** e marque o endereço real. Depois cadastre as pessoas em **Usuários**.

> Se alguém abrir o site **antes** do passo 4, o sistema cria o administrador com uma senha provisória, que aparece em `npm run cf:logs`.

Para atualizar o app depois: edite e rode `npm run deploy` de novo. Os celulares atualizam sozinhos (aparece um aviso para recarregar). Domínio próprio: painel da Cloudflare → *Workers & Pages* → `ntvs-car` → *Settings → Domains & Routes*.

### Testar no computador antes de publicar

```bash
cp .dev.vars.example .dev.vars     # defina ADMIN_PASSWORD
npm run cf:dev                     # http://localhost:8787 (o mesmo runtime da Cloudflare, rodando local)
node scripts/smoke-api.mjs http://localhost:8787 SUA_SENHA   # confere despacho, expiração e conclusão (≈ 35 s)
```

### Custos e limites (confira os valores atuais em developers.cloudflare.com)

- **Plano gratuito serve para testar; para uso real recomendo o Workers Paid (US$ 5/mês).** O motivo mais provável de problema no gratuito é o **tempo de CPU do login**: a senha é protegida com scrypt (cerca de 40 ms medidos no runtime local) e o plano gratuito limita a CPU por requisição a poucos milissegundos. Se o login falhar com o erro **1102**, é isso — o plano pago resolve.
- O tempo real mantém o Durable Object ativo enquanto houver alguém com o app aberto (cobrança por tempo ativo). Para uma equipe pequena o consumo é baixo; acompanhe em *Workers & Pages → ntvs-car → Metrics*.
- É **uma instância só por desenho** (um Durable Object) — suficiente para a equipe de um núcleo, mas não escala para milhares de usuários simultâneos.
- **Backup:** os dados ficam no SQLite do Durable Object, que oferece recuperação a um ponto no tempo (veja "SQLite-backed Durable Objects → Point-in-time recovery" na documentação). Além disso, a administração exporta as corridas em CSV.
- Diferença para o Node: as notificações push usam uma implementação própria (WebCrypto) em vez da biblioteca `web-push` — validada em teste automatizado contra a biblioteca de referência, mas **ainda não em aparelho real**.

## Rodando em um servidor Node (alternativa)

Prefira esta opção se já tiver um servidor/VPS ou quiser rodar dentro da rede da instituição.

Requisitos: **Node.js ≥ 22.13** (usa o SQLite embutido do Node, sem banco externo).

```bash
npm install
npm start
```

Na primeira execução o servidor cria o banco em `data/` e **imprime no terminal a senha provisória do administrador** (login `admin`). Entre, troque a senha e cadastre as pessoas em **Usuários**. Para definir a senha inicial você mesmo, use `ADMIN_PASSWORD`.

Para testar localmente com contas de demonstração (enfermeira, 3 motoristas, local fictício):

```bash
npm run seed:demo
```

Contas: `enfermeira`, `motorista1`, `motorista2`, `motorista3` · senha `demo1234`. **Não use em produção.**

Outros comandos:

```bash
npm test          # testes de integração do servidor (Node) e do web push
npm run dev       # reinicia ao editar o servidor
```

### Primeiro passo obrigatório: o local do NTVS

O endereço do NTVS **não vem preenchido** (o app não inventa coordenadas). Como administrador, abra **Sistema → Local do NTVS**, toque no mapa (ou busque o endereço) e salve. Até lá, o botão **NTVS** da enfermagem fica desativado com o aviso "O administrador ainda não definiu este local".

### Variáveis de ambiente

Veja `.env.example`. Para carregar um arquivo `.env`:

```bash
node --env-file=.env --disable-warning=ExperimentalWarning server/index.js
```

| Variável | Padrão | Para quê |
|---|---|---|
| `PORT` | `3000` | Porta HTTP |
| `DATA_DIR` / `DB_PATH` | `./data` | Onde fica o banco SQLite — **faça backup desta pasta** |
| `ADMIN_LOGIN` / `ADMIN_PASSWORD` / `ADMIN_NAME` | `admin` / gerada | Administrador criado na primeira execução (só se não existir nenhum) |
| `NODE_ENV=production` | — | Cookie `Secure`, cabeçalhos de produção |
| `COOKIE_SECURE` | `1` em produção | `0` apenas para testar em HTTP |
| `TRUST_PROXY` | desligado | Número de proxies na frente (ex.: `1` atrás de Nginx/Caddy) |
| `TILE_URL`, `NOMINATIM_URL`, `OSRM_URL` | serviços públicos do OpenStreetMap | Mapa, busca de endereço e rota |
| `GEO_USER_AGENT` | `NTVS-Car/…` | Identificação enviada ao Nominatim (política de uso) |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | geradas e guardadas no banco | Chaves das notificações push |

## Publicação no Node (HTTPS é obrigatório)

Geolocalização, instalação do PWA e notificações **só funcionam em HTTPS** (exceto `localhost`) — no Cloudflare isso já vem pronto. No Node, hospede em qualquer servidor com Node ≥ 22.13, coloque um proxy com certificado (Caddy, Nginx, Cloudflare Tunnel…) e use `NODE_ENV=production` e `TRUST_PROXY=1`.

### Instalando no celular

- **Android (Chrome):** abra o endereço → menu ⋮ → **Instalar app** (ou use o convite que aparece em **Ajustes**). Ao entrar como motorista, escolha **Permitir durante o uso** para a localização e **Permitir** para as notificações.
- **iPhone (Safari):** abra o endereço → **Compartilhar** → **Adicionar à Tela de Início** → abra pelo ícone → em **Ajustes**, ative as notificações. *No iOS, push só funciona no app instalado (iOS 16.4+).*

## Notificações e localização

- **Push** chega mesmo com o app fechado: **nova oferta** e cancelamentos para o motorista; para a enfermagem, **motorista aceitou**, corrida iniciada/concluída, motorista desistiu e **nenhum motorista disponível**.
- **Localização do motorista**: enviada enquanto o app está **aberto e disponível**. O app mantém a tela acesa (Wake Lock) durante o turno e envia um sinal de vida periódico.

## Ajustes dentro do app

Tema **automático/claro/escuro** · tamanho do texto · notificações do aparelho · som e vibração nos alertas · teste de localização · instalar o app · telefone de contato · trocar senha · sair.

## Segurança e privacidade

- Senhas com **scrypt**; sessão por cookie `httpOnly` + `SameSite=Lax` (token opaco, só o hash fica no banco); proteção CSRF; limite de tentativas de login; CSP e demais cabeçalhos de segurança; troca de senha obrigatória no primeiro acesso.
- A **localização do motorista só é coletada enquanto ele está disponível** e só enxergam: a administração e a enfermagem da corrida em andamento. O app guarda o trajeto das corridas para a administração — informe os motoristas (**LGPD**: finalidade, base legal e prazo de retenção devem ser definidos pela instituição).
- Endereços digitados passam pelo servidor para consultar o Nominatim/OSRM; a identidade do usuário não é enviada.

## Limitações conhecidas (leia antes de usar em produção)

1. **PWA não envia GPS com o app fechado ou a tela bloqueada** — limitação dos navegadores no Android e no iOS. Mitigação: o motorista mantém o app aberto durante o turno (tela acesa pelo Wake Lock) e o push avisa de novas ofertas. Se isso não bastar, empacotar com Capacitor é o próximo passo.
2. **Serviços públicos do OpenStreetMap** (tiles, Nominatim, OSRM) têm política de uso leve e sem garantia. Para uso real e contínuo, aponte `TILE_URL`, `NOMINATIM_URL` e `OSRM_URL` para um provedor próprio ou contratado. Sem esses serviços, o app continua funcionando com estimativas em linha reta.
3. **Push não foi testado em aparelhos reais** (o ambiente de desenvolvimento não alcança os serviços de push do Google/Apple). Teste em um Android e em um iPhone antes de depender dele.
4. Banco SQLite em um único servidor: adequado para a equipe de um núcleo; para muitos usuários simultâneos ou alta disponibilidade seria preciso trocar por um banco de rede.
5. O estado em tempo real (SSE) e o despacho vivem em um único processo (no Cloudflare, um único Durable Object) — não rode várias réplicas.

## Estrutura

```
server/         API Express 5, despacho, SSE, push — código compartilhado entre Node e Cloudflare
  app.js          aplicação Express (API)
  rides.js        regras de corrida e despacho do mais próximo
  routes/         auth, enfermagem, motorista, admin, geo
  index.js        servidor Node (estáticos + SQLite via node:sqlite)
cloudflare/     Worker + Durable Object (worker.js), SQLite do DO, web push via WebCrypto
wrangler.jsonc  configuração do deploy no Cloudflare
public/         PWA (JavaScript puro, sem build)
  js/views/       telas por perfil · js/ui.js componentes · js/map.js Leaflet
  sw.js           service worker (cache offline + push)
scripts/        build do Cloudflare, teste de fumaça da API, seed de demonstração, ícones/vendor
test/           testes de integração
```

Interface: fonte **Poppins** (hospedada junto, sem CDN), ícones Lucide, mapas Leaflet + OpenStreetMap.

---

**GAT-06 · PET-Saúde**
