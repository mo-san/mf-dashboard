FROM mf-dashboard-crawler:latest
USER root
RUN apt-get update && apt-get install -y --no-install-recommends git python3 && apt-get clean
RUN npm install -g --ignore-scripts --no-audit --no-fund @openai/codex@0.180.0
RUN mkdir -p /state/requests /state/answers /state/db /state/work /home/node/.codex /run/github && chown -R node:node /state /home/node/.codex /run/github
WORKDIR /opt/repair
COPY docker/repair/ ./
RUN chmod 755 askpass
USER node
ENTRYPOINT ["/usr/bin/tini", "--"]
