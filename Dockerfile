FROM node:22-slim

# Hugging Face Spaces runs containers as non-root UID 1000
RUN useradd -m -u 1000 user || true

WORKDIR /app

# Install dependencies first for optimal Docker layer caching
COPY --chown=1000:1000 package.json ./
RUN npm install --no-audit --no-fund

# Copy project source and build the frontend dashboard
COPY --chown=1000:1000 . .
RUN npm run build

# Ensure persistent runtime directory for WhatsApp session & config is writable by UID 1000
RUN mkdir -p /app/data && chown -R 1000:1000 /app

USER 1000

ENV NODE_ENV=production
ENV PORT=7860
ENV DATA_DIR=/app/data

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:7860/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["npm", "start"]
