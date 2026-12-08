FROM node:22-alpine

WORKDIR /app

COPY public/data/pier/ /app/public/data/pier/
COPY relay/ /app/relay/

ENV PORT=8787 \
    HOST=0.0.0.0 \
    RELAY_DATA_FILE=/app/relay/data/state.json

EXPOSE 8787

CMD ["node", "relay/server.mjs"]
