# Gastos Mensais

© Victor Ryan Severino de Morais. Todos os direitos reservados.

Controle de gastos mensais e orçamento pessoal, sem anúncios: entradas e
saídas (fixas e variáveis), visão geral do mês, parcelas, previsão de fim
de mês, comparativo com o mês anterior por categoria e por mercado, metas
por categoria com alerta, lançamento rápido (repetir último gasto e
modelos), foto do comprovante e backup em CSV/JSON.

Servidor standalone em Node (sem dependências) servindo o front
autocontido em `public/index.html`. Deploy: ver `README-DEPLOY.md`.

## Onde os dados ficam

Num arquivo JSON local do servidor: `data/gastos.json` (ou
`$DATA_DIR/gastos.json`, se a variável `DATA_DIR` estiver definida).
Lançamentos, metas, modelos, fotos de comprovante (comprimidas no
aparelho) e o estado de sincronização vivem nesse arquivo; ele é criado
vazio na primeira subida e **não vai para o GitHub** (`data/` está no
`.gitignore`). Dados antigos sem os campos novos são migrados de forma
aditiva: nada quebra nem some.

Não há login: é um app pessoal de um usuário só. Quem tiver o link vê e
edita os lançamentos — não compartilhe o endereço publicamente.

## Sincronização com a Lista de Compras

Funciona entre os standalones: o servidor do Gastos busca as compras
finalizadas no servidor da Lista de Compras (MyList,
`mylist-iskk.onrender.com`, mesma API pública sem login) ao abrir o app e
no botão **"Sincronizar agora"**. Cada compra entra como gasto de
**Mercado** com o mercado marcado, sem duplicar, sem ressuscitar
lançamento apagado e sem sobrescrever edição manual. Se o servidor da
Lista estiver dormindo ou fora do ar, o app avisa e segue funcionando —
nada trava e a próxima sincronização traz o que faltou.

Limites honestos da sincronização:

- Ela traz as compras que o servidor da Lista ainda tem (o histórico que
  ele expõe). Se o disco gratuito da Lista resetar, compras antigas que
  nunca foram sincronizadas não têm como voltar por aqui.
- Sem login nos dois lados: quem tiver os endereços vê os dados. É o
  mesmo modelo dos outros apps pessoais.

## Limitações

- **Render Free tem disco efêmero**: `data/gastos.json` pode resetar em
  restart/deploy, apagando lançamentos, metas, modelos e fotos. Faça
  backup exportando o JSON dentro do app de tempos em tempos (o JSON leva
  as fotos; o CSV, não). Persistência de verdade pede disco pago ou
  banco externo numa próxima etapa.
- Dorme após ~15 min sem uso no Free; a primeira abertura demora
  ~30–60s.
- Termos e Privacidade ficam em `/termos` e `/privacidade`, fora da tela
  principal.
