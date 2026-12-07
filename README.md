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

## Rodando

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
npm test          # testes de integração do servidor (11 testes)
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

## Publicação (HTTPS é obrigatório)

Geolocalização, instalação do PWA e notificações **só funcionam em HTTPS** (exceto `localhost`). Hospede em qualquer servidor com Node ≥ 22.13, coloque um proxy com certificado (Caddy, Nginx, Cloudflare Tunnel…) e use `NODE_ENV=production` e `TRUST_PROXY=1`.

### Instalando no celular

- **Android (Chrome):** abra o endereço → menu ⋮ → **Instalar app** (ou use o convite que aparece em **Ajustes**).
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
5. O estado em tempo real (SSE) e o despacho vivem em um único processo — não rode várias réplicas.

## Estrutura

```
server/         API Express 5, despacho, SSE, push, SQLite (node:sqlite)
  rides.js        regras de corrida e despacho do mais próximo
  routes/         auth, enfermagem, motorista, admin, geo
public/         PWA (JavaScript puro, sem build)
  js/views/       telas por perfil · js/ui.js componentes · js/map.js Leaflet
  sw.js           service worker (cache offline + push)
scripts/        seed de demonstração e geração de ícones/vendor
test/           testes de integração
```

Interface: fonte **Poppins** (hospedada junto, sem CDN), ícones Lucide, mapas Leaflet + OpenStreetMap.

---

**GAT-06 · PET-Saúde**
