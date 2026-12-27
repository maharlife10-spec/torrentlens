FROM node:20-slim


RUN apt-get update && apt-get install -y --no-install-recommends aria2 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY torrentlens-fullstack/package.json ./
RUN npm install --omit=dev

COPY torrentlens-fullstack/server.js ./
COPY torrentlens-fullstack/public ./public

ENV PORT=8080
EXPOSE 8080

CMD ["npm", "start"]
