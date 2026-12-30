FROM mf-dashboard-repair:latest
USER root
WORKDIR /seed
COPY --chown=node:node package.json pnpm-*.yaml ./
COPY --chown=node:node apps/ apps/
COPY --chown=node:node packages/ packages/
RUN chown -R node:node /seed /app
USER node
ENV PNPM_HOME=/home/node/.pnpm CI=true
# The controller installs dependencies again in a new checkout with networking disabled.
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY --chown=node:node . .
COPY --chown=node:node docker/repair/ /opt/repair/
ENV PYTHONPATH=/opt/repair PYTHONDONTWRITEBYTECODE=1 npm_config_offline=true pnpm_config_offline=true
CMD ["python3", "-u", "/opt/repair/e2e/test_flow.py"]
