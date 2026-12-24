# Gastos Mensais — deploy (GitHub + Render)

© Victor Ryan Severino de Morais. Todos os direitos reservados.

Servidor standalone em Node (sem dependências) do **Gastos Mensais**:
entradas e saídas, parcelas, previsão, comparativo, metas com alerta,
lançamento rápido, foto do comprovante e backup CSV/JSON. Os dados ficam
em `data/gastos.json` no servidor (ver avisos abaixo). A sincronização
com a Lista de Compras busca as compras finalizadas no servidor
standalone da Lista — detalhes no `README.md`.

## Rodar local
```bash
npm install
npm start
# abrir http://localhost:8787  ·  saúde: /health
```

## Subir no Render (1 vez)
1. Render → **New +** → **Web Service** → conectar o repositório GitHub
   `viryanxy-source/gastos-mensais` (privado: autorizar o Render a ler o repo).
2. Runtime **Node**, plano **Free**.
3. **Build Command:** `npm install`
4. **Start Command:** `npm start`
5. **Create Web Service** e esperar ficar **Live**. Saúde: `/health`.

## Atualizar depois
Push no GitHub → Render → **Manual Deploy → Deploy latest commit** → esperar **Live**.

## Avisos honestos (plano Free)
- Dorme após ~15 min sem uso; primeira abertura demora ~30–60s
  (a tela de carregamento do APK esconde essa espera).
- **Disco efêmero**: `data/gastos.json` pode resetar em restart/deploy,
  apagando lançamentos, metas, modelos e fotos. Backup: exportar o JSON
  dentro do app.
- Sem login: quem tiver o link vê e edita os lançamentos. Não divulgue
  o endereço.
- Termos e Privacidade ficam em `/termos` e `/privacidade`, fora da tela
  principal.
