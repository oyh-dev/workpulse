FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY bin ./bin
COPY config ./config
RUN mkdir -p /app/data && chown -R node:node /app
USER node
ENV WORKPULSE_DB_PATH=/app/data/workpulse.sqlite
EXPOSE 8787
CMD ["node", "bin/workpulse.js", "serve", "--config", "config/workpulse.json"]
