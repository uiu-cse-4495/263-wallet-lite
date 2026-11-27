export NODE_ENV=production
export PORT=4000
export TEAM_DATABASE_ADMIN_URL='postgres://stqa:stqa@localhost:5433/postgres'
export DATABASE_URL='postgres://stqa:stqa@localhost:5433/stqa_template_wallet_lite'
export TEMPLATE_DATABASE_NAME=stqa_template_wallet_lite
export CONTEXT_SIGNING_SECRET=eta-copy-kore-ene-boshate-hobe
export APP_JWT_SECRET=eta-temon-important-kono-secret-na
export WALLET_ENABLE_TEST_ENDPOINTS=false

npm run init-template
pm2 start src/server.js --name stqa-test-wallet-lite
pm2 save