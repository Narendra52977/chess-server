FROM node:18

# Install Stockfish engine and ca-certificates (if needed for network)
RUN apt-get update && apt-get install -y stockfish ca-certificates && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --production

COPY . .

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://localhost:${PORT:-3000}/api/status || exit 1

# Start application
CMD ["node", "index.js"]
