FROM node:22-slim

WORKDIR /app

# Install dependencies cleanly (including devDependencies for Vite build)
COPY --chown=node:node package.json ./
RUN npm install --include=dev --no-audit --no-fund

# Copy project source and build frontend assets
COPY --chown=node:node . .
RUN npm run build

# Ensure runtime data directory (WhatsApp session & config) is writable by built-in non-root user
RUN mkdir -p /app/data && chown -R node:node /app

USER node

ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/app/data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["npm", "start"]
