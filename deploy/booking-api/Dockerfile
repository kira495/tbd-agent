FROM mcr.microsoft.com/playwright:v1.62.1-noble

ENV NODE_ENV=production \
    PORT=8080 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

WORKDIR /app/deploy/booking-api
COPY deploy/booking-api/package.json deploy/booking-api/package-lock.json ./
RUN npm ci --omit=dev

COPY deploy/booking-api/*.mjs ./
COPY services/extraction-broker/*.mjs /app/services/extraction-broker/
COPY packs/runtime/*.js /app/packs/runtime/
COPY extension/lib/site-pack-core.js /app/extension/lib/site-pack-core.js
COPY extension/lib/verticals/lodging-core.js /app/extension/lib/verticals/lodging-core.js
COPY extension/packs/booking.js /app/extension/packs/booking.js

USER pwuser
EXPOSE 8080
CMD ["node", "server.mjs"]
