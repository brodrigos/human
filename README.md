# human

Sandbox cooperativo visto de cima: um mapa compartilhado, alguns amigos e quase nada nas mãos. O servidor manda no mundo; todo mundo joga na mesma sala persistente, junta recursos, fabrica ferramentas, constrói uma base e escava o chão atrás de minério.

Projeto em desenvolvimento (v0.1.2). A meta da primeira fase vai até o cobre.

![jogador cavando perto de veios de carvão](docs/captura.png)

## O que já existe

- **Mapa infinito**: o mundo cresce conforme você explora. Cada lado ganha uma faixa nova quando alguém chega perto da borda.
- **Ilhas e mar**: oceano fundo separa as terras. Só se chega às ilhas de barco; a pé a água bloqueia.
- **Morros muito altos**, com paredões de rocha, já pensando nas cavernas dentro deles.
- Mundo gerado com relevo contínuo, costa, floresta, morro e rocha.
- Vários jogadores na mesma sala, com link de convite, chat e mundo salvo em disco.
- Coleta de recursos com animação, ferramentas e tempo de trabalho.
- Fabricação em cadeia: corda, machadinha, picareta, tábua, tijolo, carvão vegetal, barra de cobre, fio, martelo e barco.
- **Barco**: atravessa o mar e chega às ilhas. Entra e sai com `V` ou com o botão **Barco**.
- Construções: fogueira, bancada, piso, parede, baú compartilhado e forno que funde cobre.
- Eras e descobertas: Mãos → Pedra → Fogo → Cerâmica → Cobre.
- **Edição do terreno**: cava-se o chão tile a tile (até 10 cortes) e aterra-se com a terra que sai da cova.
- **Minérios enterrados**: veios escondidos de carvão e cobre até 7 cortes de profundidade. Quanto mais fundo, maior o veio. Um sinal de prospecção avisa quando há veio por perto.
- **Árvores e pedras com regra nova**: cortar uma árvore dá madeira e 3 mudas, mas ela não nasce de novo. A muda plantada vira outra árvore. Pedra solta e minério também não voltam.
- Controle por teclado e mouse no desktop; no iPhone, toque, pinça para zoom e botões na tela.

## Requisitos

- Node.js 20 ou mais novo (testado com Node 24).
- npm 10 ou mais novo.
- Navegador com WebGL 2 (Chrome, Safari, Firefox). No iPhone, Safari atualizado.

## Instalar e rodar em desenvolvimento

```bash
git clone https://github.com/brodrigos/human.git
cd human
npm ci
npm run dev
```

Abra `http://localhost:3000`.

O `npm run dev` sobe dois processos:

| Processo | Porta | O que faz |
| --- | --- | --- |
| Vite | 3000 | Serve o cliente e recarrega ao salvar. Encaminha `/ws` para o servidor. |
| Servidor do jogo | 3001 | Simulação autoritativa, WebSocket em `/ws` e arquivos da pasta `data/`. |

Para jogar no iPhone na mesma rede Wi-Fi, abra `http://IP-DO-SEU-COMPUTADOR:3000`. O Vite já escuta em `0.0.0.0`.

## Build e produção

```bash
npm run build   # checa os tipos e gera o cliente em dist/
npm start       # serve dist/ e o WebSocket na mesma porta
```

Por padrão o servidor usa a porta `3001`. Para trocar:

```bash
PORT=8080 npm start
```

Abra `http://localhost:8080`. Em produção, coloque um proxy reverso (Caddy, Nginx) na frente e encaminhe também o caminho `/ws`, com suporte a WebSocket. Sem isso o jogo abre, mas não conecta.

O servidor tem um teste de vida em `GET /health`, que responde `{"ok":true,"rooms":[...]}`.

## Scripts

| Comando | O que faz |
| --- | --- |
| `npm run dev` | Cliente e servidor juntos, com recarga. |
| `npm run dev:client` | Só o Vite na porta 3000. |
| `npm run dev:server` | Só o servidor, com recarga, na porta 3001. |
| `npm run build` | `tsc --noEmit` e depois `vite build`. |
| `npm start` | Servidor de produção, serve `dist/`. |
| `npm run typecheck` | Só a checagem de tipos. |

## Variáveis de ambiente

| Nome | Padrão | Uso |
| --- | --- | --- |
| `PORT` | `3001` | Porta HTTP e WebSocket do servidor de produção. |

## Salvamento do mundo

Cada sala é salva em `data/rooms/<sala>.json` a cada 30 segundos e quando um jogador sai. O arquivo guarda a semente do mapa, o tamanho atual do mundo, os cortes de escavação, os veios já encontrados, as árvores plantadas, os recursos colhidos, as construções, as descobertas, os baús, os fornos, o barco e os inventários.

O mapa cresce no servidor e cada cliente refaz o chão novo a partir da mesma semente. Por isso o mundo continua igual para todo mundo, mesmo depois de crescer muito.

Para começar um mundo novo, apague o arquivo da sala com o servidor parado. A pasta `data/rooms/` está no `.gitignore`.

## Como jogar

Ao abrir o jogo, digite um nome e uma sala. Use o botão **Copiar convite** para mandar o link da sala para os amigos: quem entrar pelo link cai no mesmo mundo.

### Teclado e mouse

| Controle | Ação |
| --- | --- |
| `W A S D` ou setas | Andar |
| Clique direito | Andar até um ponto |
| Clique esquerdo | Coletar recurso · usar estrutura |
| Rodinha | Zoom |
| `C` | Fabricação |
| `B` | Construir |
| `E` | Modo cavar |
| `R` | Modo aterrar |
| `P` | Modo plantar |
| `V` | Entrar ou sair do barco |
| `Enter` | Conversar |
| `Esc` | Fechar painel ou cancelar |
| `H` | Ajuda |

### Toque (iPhone)

- Toque no chão para andar até o ponto, ou no recurso para coletar.
- Arraste para rolar a câmera e use a pinça para o zoom.
- Os botões **Fabricar**, **Construir**, **Cavar**, **Plantar**, **Barco**, **Chat** e **?** ficam na tela.

### Cavar e achar minério

1. Faça uma picareta de pedra (gravetos, pedra e corda) para minerar rocha e veios.
2. Toque em **Cavar** (ou aperte `E`) e toque num tile perto de você. Cada golpe desce o chão um pouco e rende **1 Terra** (ou **1 Pedra**, em chão de rocha).
3. Ao cavar o primeiro nível, pode aparecer o aviso "Sinal de ... por perto". Cave os tiles ao redor para achar o veio.
4. Quando o corte atinge a profundidade do veio, o tile vira rocha e rende o minério: carvão ou cobre.
5. **Aterrar** (ou `R`) devolve um corte e gasta 1 Terra. A cova rasa volta ao nível original.
6. Cada tile aceita até 10 cortes. O chão perto da água não desce mais, para a água não entrar: os poços fundos ficam no alto do morro.
7. Veio fundo rende mais: veio de profundidade 3 ou mais dá 2 minérios por tile; de profundidade 6 ou mais dá 3. Cortes vizinhos e fundos formam uma trincheira para atravessar o morro.

### Árvores, pedras e mudas

- Uma árvore cortada dá 2 Madeira, 1 Graveto e 3 Mudas. Ela não nasce de novo.
- Aperte `P` (ou toque em **Plantar**) e toque em campo, floresta ou morro vazio. Gasta 1 muda e nasce uma árvore.
- Não dá para plantar em cova: aterre antes.
- Pedra solta, carvão, cobre e ferro também não voltam depois de extraídos.

### Barco e ilhas

1. Faça uma bancada (8 Madeira e 4 Pedra).
2. Fabrique um **Barco** na bancada: 10 Madeira e 3 Corda.
3. Fique numa praia, com água a até 3 tiles, e aperte `V` (ou toque em **Barco**). Você entra no barco.
4. No mar, ande com `W A S D`, com toque no mapa, ou clique com o botão direito. Coletar, cavar e construir ficam bloqueados enquanto você está no barco.
5. Ao chegar numa ilha, aperte `V` de novo. Você desce no primeiro chão livre perto do barco.
6. O barco fica no inventário: não se perde na água. Para voltar, entre de novo perto da margem.

Ferro já aparece no mapa, mas pede picareta de bronze: fica para a próxima fase.

## Estrutura do projeto

```
index.html          Página do jogo e textos da interface
src/                Cliente
  main.ts           Entrada, entrada do jogador, rede e modos
  render.ts         Render isométrico 2.5D, jogador, covas e construções
  state.ts          Estado local e aplicação dos ticks do servidor
  ui.ts             Painéis, hotbar, chat, toasts e ajuda
  net.ts            WebSocket com reconexão
  style.css         Estilo da interface
  terrainGL.ts      Camada WebGL do terreno
server/             Servidor
  index.ts          HTTP, WebSocket e laço de tick
  sim.ts            Sala: mundo, jogadores, coleta, cavar, fabricação, save
shared/             Código comum aos dois lados
  constants.ts      Constantes de simulação e alcances
  data.ts           Itens, receitas, construções, eras
  types.ts          Tipos e mensagens cliente/servidor
  worldgen.ts       Geração do mundo, relevo e veios enterrados
docs/captura.png    Imagem usada neste README
```

O servidor tem a palavra final: o cliente só pede ações e desenha o estado que recebe, a 15 ticks por segundo.

## Limites conhecidos

- A fase vai até o cobre. Bronze, ferro e eletricidade ainda não têm ferramenta nem receita.
- Não há áudio.
- O salvamento é um arquivo JSON por sala; não use este projeto como servidor público grande sem trocar o armazenamento.
- Sem login: a identidade é um token no navegador. Não use em rede aberta sem controle de acesso.

## Versões

- **v0.1.2** — mapa infinito que cresce com a exploração, ilhas que só se alcançam de barco e morros muito mais altos.
- **v0.1.1** — árvores não nascem de novo e dão 3 mudas; pedra e minério não voltam; plantar muda no chão.
- **v0.1.0** — primeiro release: mundo compartilhado, coleta, fabricação, construções, forno, chat e edição do terreno com veios enterrados.

Veja todas as versões na página de [releases](https://github.com/brodrigos/human/releases).
