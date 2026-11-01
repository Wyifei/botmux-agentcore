# Build from containers/:  docker build --platform linux/arm64 -f codex/Dockerfile -t <repo>:<tag> .
FROM public.ecr.aws/docker/library/python:3.12-slim-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates curl ripgrep \
    && rm -rf /var/lib/apt/lists/*

# Collector for the CLI's native metrics (Coding Agent Insights), pinned.
ARG OTELCOL_VERSION=0.116.1
RUN curl -fsSL -o /tmp/otelcol.tar.gz \
      "https://github.com/open-telemetry/opentelemetry-collector-releases/releases/download/v${OTELCOL_VERSION}/otelcol-contrib_${OTELCOL_VERSION}_linux_arm64.tar.gz" \
    && tar -xzf /tmp/otelcol.tar.gz -C /usr/local/bin otelcol-contrib \
    && rm /tmp/otelcol.tar.gz

# Codex CLI (static musl build), pinned and checksummed.
ARG CODEX_VERSION=0.166.0
ARG CODEX_SHA256=94eb707605ec2646b2e05b7edf7c4e7b3ccf02b16237c34ae9beb8cfb7f810a9
RUN curl -fsSL -o /tmp/codex.tar.gz \
      "https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/codex-aarch64-unknown-linux-musl.tar.gz" \
    && echo "${CODEX_SHA256}  /tmp/codex.tar.gz" | sha256sum -c - \
    && mkdir /tmp/codex && tar -xzf /tmp/codex.tar.gz -C /tmp/codex \
    && install -m 755 "$(find /tmp/codex -type f -name 'codex*' | head -1)" /usr/local/bin/codex \
    && rm -rf /tmp/codex /tmp/codex.tar.gz \
    && codex --version

# SigV4 stdio proxy to the AgentCore Gateway, in its own venv so the
# service's ADOT auto-instrumentation and dependency pins never reach it.
RUN python -m venv /opt/mcp-proxy && /opt/mcp-proxy/bin/pip install --no-cache-dir mcp-proxy-for-aws==1.7.0

WORKDIR /app
COPY codex/requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir --timeout 60 --retries 5 -r /app/requirements.txt

COPY common/botmux_container /app/botmux_container
COPY common/otel-collector-config.yaml common/entrypoint.sh /app/
COPY common/bin/botmux common/bin/mcp-proxy-lenient common/bin/git-credential-botmux /usr/local/bin/
COPY codex/app.py codex/codex_driver.py /app/
# Plain `git clone/fetch/pull` against github.com get a read-only token.
RUN chmod +x /app/entrypoint.sh /usr/local/bin/botmux /usr/local/bin/git-credential-botmux \
    && git config --system credential.https://github.com.helper botmux

ENV BOTMUX_WORKSPACE=/mnt/workspace \
    CODEX_HOME=/mnt/workspace/.codex \
    BOTMUX_CODEX_CLI_VERSION=0.166.0 \
    HOME=/root \
    SHELL=/bin/bash \
    PYTHONUNBUFFERED=1 \
    BOTMUX_AGENT_KIND=codex \
    DOCKER_CONTAINER=1 \
    OTEL_PYTHON_STARLETTE_EXCLUDED_URLS=invocations,ping \
    OTEL_BAGGAGE_SPAN_ATTRIBUTE_KEYS=user.id,botmux.turn_id
# DOCKER_CONTAINER makes BedrockAgentCoreApp bind 0.0.0.0 even where /.dockerenv is absent.
# Codex runs with --dangerously-bypass-approvals-and-sandbox: on AgentCore
# Instances the session's EC2 instance is the isolation boundary.
# No HTTP server spans: each turn is traced from its own root span
# (botmux_container/turn_trace.py).

EXPOSE 8080
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["opentelemetry-instrument", "python", "app.py"]
