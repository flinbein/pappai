FROM node:26-alpine
WORKDIR /opt/pappai
RUN apk add --no-cache bubblewrap git jq nano python3 tini viu \
    && ln -s xterm-256color /etc/terminfo/x/xterm-sixel
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src ./src
RUN install -m 0755 src/pappai /usr/local/bin/pappai \
    && ln -s pappai /usr/local/bin/upload && ln -s pappai /usr/local/bin/download
COPY examples ./examples
RUN mkdir -p /var/lib/pappai/tmp /workspace
EXPOSE 8080
# tini reaps orphaned sandbox processes; the controller would otherwise be PID 1.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--enable-experimental-regexp-engine-on-excessive-backtracks", "src/server.ts"]
