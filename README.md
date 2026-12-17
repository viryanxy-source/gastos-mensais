# Gastos Mensais

© Victor Ryan Severino de Morais. Todos os direitos reservados.

Controle de gastos mensais e orçamento pessoal, sem anúncios: entradas e
saídas (fixas e variáveis), visão geral do mês com comparação ao mês
anterior, gastos por categoria, metas por categoria e exportação em
CSV/JSON.

Servidor standalone em Node (sem dependências) servindo o build do espaço
Muse `gastos-mensais` em `public/`. Deploy: ver `README-DEPLOY.md`.

## Onde os dados ficam

Num arquivo JSON local do servidor: `data/gastos.json` (ou
`$DATA_DIR/gastos.json`, se a variável `DATA_DIR` estiver definida).
Lançamentos, metas e o estado de importação vivem nesse arquivo; ele é
criado vazio na primeira subida e **não vai para o GitHub** (`data/` está
no `.gitignore`).

Não há login: é um app pessoal de um usuário só. Quem tiver o link vê e
edita os lançamentos — não compartilhe o endereço publicamente.

## Sincronização com a Lista de Compras — situação honesta

No Muse, este app sincroniza com o app **Lista de Compras**: as compras
finalizadas lá entram aqui como gasto de **Mercado**, sem duplicar, sem
ressuscitar lançamento apagado e sem sobrescrever edição manual.

**Nesta versão standalone isso NÃO acontece automaticamente.** Os dois
apps rodariam em servidores separados, sem canal entre eles, e aqui não
há o agente do Muse para buscar as compras do outro lado.

O que funciona sozinho nesta versão:

- Tudo o que é manual: lançar entrada/saída (inclusive Mercado, pelo
  botão **+**), editar, apagar, metas por categoria, visão geral,
  comparação com o mês anterior e exportação CSV/JSON.
- O botão **"Sincronizar agora"** não quebra a tela: ele responde com um
  aviso de que a sincronização automática não está ligada nesta versão.
  O texto do cartão da Lista de Compras na tela inicial também foi
  ajustado no build copiado para dizer isso, em vez de prometer
  "conectado".

O que quebra / não acontece:

- Compra finalizada na Lista de Compras **não** vira gasto de Mercado
  aqui sozinha. É preciso lançar o Mercado manualmente (valor e data).
- Os dados do Muse não vêm junto: esta versão começa vazia. Para trazer
  o histórico, exporte o CSV/JSON no Muse e relance/importe — hoje não
  há importação de CSV na tela.

Caminho futuro (quando quiser religar):

1. **Os dois apps no mesmo servidor** (um único processo servindo Lista
   de Compras e Gastos Mensais, compartilhando o arquivo/banco): aí a
   sincronização volta a ser interna e automática.
2. **Endpoint de importação**: a action `importShoppingPurchases` já
   existe neste servidor com a mesma deduplicação do Muse (por
   `sourceRef`, respeitando edição manual e lançamento apagado). Se a
   Lista de Compras standalone expuser as compras finalizadas (ou um
   script fizer a ponte), basta POSTar em `/actions` com
   `{ "action": "importShoppingPurchases", "args": { "purchases": [...] } }`
   — cada compra com `sourceRef`, `totalCents`, `itemCount` e `date`
   (YYYY-MM-DD). Hoje nada chama isso automaticamente, e esse endpoint
   não tem autenticação (mesma observação do link acima).

## Limitações

- **Render Free tem disco efêmero**: `data/gastos.json` pode resetar em
  restart/deploy, apagando lançamentos e metas. Faça backup exportando
  CSV/JSON dentro do app de tempos em tempos. Persistência de verdade
  pede disco pago ou banco externo (ex.: Supabase) numa próxima etapa.
- Dorme após ~15 min sem uso no Free; a primeira abertura demora
  ~30–60s.
- Termos e Privacidade ficam em `/termos` e `/privacidade`, fora da tela
  principal.
