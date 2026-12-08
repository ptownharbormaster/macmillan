# MacMillan Pier Phase 4D Telemetry Relay container (used by Railway auto-detect and local Docker).
# The static 3D frontend is deployed separately to GitHub Pages via .github/workflows/deploy-pages.yml.
FROM node:22-alpine

WORKDIR /app

COPY public/data/pier/infra_points.geojson public/data/pier/infra_lines.geojson /app/public/data/pier/
COPY relay/ /app/relay/

RUN mkdir -p /app/relay/data

ENV PORT=8787 \
    HOST=0.0.0.0 \
    RELAY_DATA_FILE=/app/relay/data/state.json

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "relay/server.mjs"]
