# Build from containers/:  docker build --platform linux/arm64 -f claude-code/Dockerfile -t <repo>:<tag> .
FROM public.ecr.aws/docker/library/python:3.12-slim-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates curl ripgrep \
    && rm -rf /var/lib/apt/lists/*

# Collector for the CLI's native telemetry (Coding Agent Insights), pinned.
ARG OTELCOL_VERSION=0.116.1
RUN curl -fsSL -o /tmp/otelcol.tar.gz \
      "https://github.com/open-telemetry/opentelemetry-collector-releases/releases/download/v${OTELCOL_VERSION}/otelcol-contrib_${OTELCOL_VERSION}_linux_arm64.tar.gz" \
    && tar -xzf /tmp/otelcol.tar.gz -C /usr/local/bin otelcol-contrib \
    && rm /tmp/otelcol.tar.gz

# SigV4 stdio proxy to the AgentCore Gateway, in its own venv so the
# service's ADOT auto-instrumentation and dependency pins never reach it.
RUN python -m venv /opt/mcp-proxy && /opt/mcp-proxy/bin/pip install --no-cache-dir mcp-proxy-for-aws==1.7.0

WORKDIR /app
COPY claude-code/requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir --timeout 60 --retries 5 -r /app/requirements.txt

COPY common/botmux_container /app/botmux_container
COPY common/otel-collector-config.yaml common/entrypoint.sh /app/
COPY common/bin/botmux common/bin/mcp-proxy-lenient common/bin/git-credential-botmux /usr/local/bin/
COPY claude-code/app.py claude-code/claude_driver.py /app/
# Plain `git clone/fetch/pull` against github.com get a read-only token.
RUN chmod +x /app/entrypoint.sh /usr/local/bin/botmux /usr/local/bin/git-credential-botmux \
    && git config --system credential.https://github.com.helper botmux

ENV CLAUDE_CODE_USE_BEDROCK=1 \
    DISABLE_AUTOUPDATER=1 \
    BOTMUX_WORKSPACE=/mnt/workspace \
    CLAUDE_CONFIG_DIR=/mnt/workspace/.claude \
    HOME=/root \
    PYTHONUNBUFFERED=1 \
    IS_SANDBOX=1 \
    BOTMUX_AGENT_KIND=claude-code \
    DOCKER_CONTAINER=1 \
    OTEL_PYTHON_STARLETTE_EXCLUDED_URLS=invocations,ping \
    OTEL_BAGGAGE_SPAN_ATTRIBUTE_KEYS=user.id,botmux.turn_id
# DOCKER_CONTAINER makes BedrockAgentCoreApp bind 0.0.0.0 even where /.dockerenv is absent.
# IS_SANDBOX lets Claude Code use bypassPermissions as root: on AgentCore
# Instances that root has no Linux capabilities, and the session's EC2
# instance is the isolation boundary (docs/spike-results.md, S6).
# No HTTP server spans: the provider polls /invocations every second, so each
# turn is traced from its own root span instead (botmux_container/turn_trace.py).

EXPOSE 8080
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["opentelemetry-instrument", "python", "app.py"]
