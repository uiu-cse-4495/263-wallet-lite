FROM node:22-alpine
WORKDIR /app

COPY backend-sdk/package.json /backend-sdk/package.json
COPY backend-sdk/src /backend-sdk/src
RUN npm install --omit=dev --prefix /backend-sdk
COPY backends/stqa-test-wallet-lite/package.json ./
RUN npm install --omit=dev
COPY backends/stqa-test-wallet-lite/ ./

EXPOSE 4000
CMD ["npm", "start"]
