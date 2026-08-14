FROM mcr.microsoft.com/playwright:v1.59.1-noble

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential openbox supervisor x11vnc xvfb novnc websockify \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . ./
RUN chmod +x /app/docker/start-vnc.sh && mkdir -p /app/data /var/log/supervisor

ENV NODE_ENV=production \
  TZ=Asia/Shanghai \
  DISPLAY=:99 \
  REMOTE_DESKTOP=true \
  PORT=3000

EXPOSE 3000
CMD ["/usr/bin/supervisord", "-c", "/app/docker/supervisord.conf"]
