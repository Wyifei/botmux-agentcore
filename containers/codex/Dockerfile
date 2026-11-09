# Build from containers/:  docker build --platform linux/arm64 -f codex/Dockerfile -t <repo>:<tag> .
#
# Multi-stage: downloads, the JDK and the Python environments are prepared in
# throwaway stages; the final image gets only their results, not curl
# leftovers, archives, compilers or pip caches. The toolchain stanzas are the
# same in claude-code/Dockerfile; keep them in step.
ARG PYTHON_IMAGE=public.ecr.aws/docker/library/python:3.12-slim-bookworm
ARG JDK_IMAGE=public.ecr.aws/docker/library/eclipse-temurin:8-jdk-jammy

# ── downloads (pinned, checksummed) ───────────────────────────────────────
FROM ${PYTHON_IMAGE} AS fetch
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates unzip xz-utils
WORKDIR /out
# Collector for the CLI's native metrics (Coding Agent Insights).
ARG OTELCOL_VERSION=0.116.1
RUN curl -fsSL --retry 8 --retry-delay 10 --retry-max-time 300 --retry-all-errors -o /tmp/otelcol.tar.gz \
      "https://github.com/open-telemetry/opentelemetry-collector-releases/releases/download/v${OTELCOL_VERSION}/otelcol-contrib_${OTELCOL_VERSION}_linux_arm64.tar.gz" \
    && tar -xzf /tmp/otelcol.tar.gz -C /out otelcol-contrib
# Maven 3.9 runs on Java 8.
ARG MAVEN_VERSION=3.9.11
ARG MAVEN_SHA512=bcfe4fe305c962ace56ac7b5fc7a08b87d5abd8b7e89027ab251069faebee516b0ded8961445d6d91ec1985dfe30f8153268843c89aa392733d1a3ec956c9978
RUN curl -fsSL --retry 8 --retry-delay 10 --retry-max-time 300 --retry-all-errors -o /tmp/maven.tar.gz \
      "https://archive.apache.org/dist/maven/maven-3/${MAVEN_VERSION}/binaries/apache-maven-${MAVEN_VERSION}-bin.tar.gz" \
    && echo "${MAVEN_SHA512}  /tmp/maven.tar.gz" | sha512sum -c - \
    && mkdir /out/maven && tar -xzf /tmp/maven.tar.gz -C /out/maven --strip-components=1
# Node.js for JavaScript/TypeScript repositories; extracted over /usr/local.
ARG NODE_VERSION=24.22.2
ARG NODE_SHA256=eb187837a2230d4047161ac0be008584e16b46f726e9c9490ee35dc6b17d9ba8
RUN curl -fsSL --retry 8 --retry-delay 10 --retry-max-time 300 --retry-all-errors -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-arm64.tar.xz" \
    && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
    && mkdir /out/node && tar -xJf /tmp/node.tar.xz -C /out/node --strip-components=1 \
    && rm /out/node/CHANGELOG.md /out/node/LICENSE /out/node/README.md
# GitHub CLI for pull requests and issues. /usr/local/bin/gh (common/bin/gh)
# runs it with the token from the git credential helper.
ARG GH_VERSION=2.103.3
ARG GH_SHA256=ee32df2323c8847f5fac6cb6b4b69ca75828e9329a8f22f677021f7b3306ce63
RUN curl -fsSL --retry 8 --retry-delay 10 --retry-max-time 300 --retry-all-errors -o /tmp/gh.tar.gz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_arm64.tar.gz" \
    && echo "${GH_SHA256}  /tmp/gh.tar.gz" | sha256sum -c - \
    && mkdir /tmp/gh && tar -xzf /tmp/gh.tar.gz -C /tmp/gh --strip-components=1 \
    && install -D -m 755 /tmp/gh/bin/gh /out/gh/gh
# Gradle 8.x (Gradle 9 needs Java 17 to run), optional: it is the largest
# layer (~130 MB compressed), and projects with ./gradlew download their own
# version into GRADLE_USER_HOME anyway. WITH_GRADLE=true (cdk.json
# botmux:imageWithGradle) installs it; otherwise /opt/gradle stays empty.
ARG WITH_GRADLE=false
ARG GRADLE_VERSION=8.14.3
ARG GRADLE_SHA256=bd71102213493060956ec229d946beee57158dbd89d0e62b91bca0fa2c5f3531
RUN mkdir -p /out/gradle && if [ "$WITH_GRADLE" = "true" ]; then \
      curl -fsSL --retry 8 --retry-delay 10 --retry-max-time 300 --retry-all-errors -o /tmp/gradle.zip "https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip" \
      && echo "${GRADLE_SHA256}  /tmp/gradle.zip" | sha256sum -c - \
      && unzip -q /tmp/gradle.zip -d /tmp && cp -a /tmp/gradle-${GRADLE_VERSION}/. /out/gradle/; \
    fi
# Codex CLI (static musl build).
ARG CODEX_VERSION=0.166.0
ARG CODEX_SHA256=94eb707605ec2646b2e05b7edf7c4e7b3ccf02b16237c34ae9beb8cfb7f810a9
RUN curl -fsSL --retry 8 --retry-delay 10 --retry-max-time 300 --retry-all-errors -o /tmp/codex.tar.gz \
      "https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/codex-aarch64-unknown-linux-musl.tar.gz" \
    && echo "${CODEX_SHA256}  /tmp/codex.tar.gz" | sha256sum -c - \
    && mkdir /tmp/codex && tar -xzf /tmp/codex.tar.gz -C /tmp/codex \
    && install -m 755 "$(find /tmp/codex -type f -name 'codex*' | head -1)" /out/codex
# Companion process Codex spawns for its "code mode" tools (models such as
# gpt-6.1-terra use them); without it every shell tool call fails to start.
ARG CODEX_CODE_MODE_HOST_SHA256=ac98d1f878e353a16cba711fd47bfef2f6c814109bdd819ee2b6b6d6a19701e7
RUN curl -fsSL --retry 8 --retry-delay 10 --retry-max-time 300 --retry-all-errors -o /tmp/cmh.tar.gz \
      "https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/codex-code-mode-host-aarch64-unknown-linux-musl.tar.gz" \
    && echo "${CODEX_CODE_MODE_HOST_SHA256}  /tmp/cmh.tar.gz" | sha256sum -c - \
    && mkdir /tmp/cmh && tar -xzf /tmp/cmh.tar.gz -C /tmp/cmh \
    && install -m 755 "$(find /tmp/cmh -type f -name 'codex-code-mode-host*' | head -1)" /out/codex-code-mode-host

# ── JDK 8 (Debian 12 has no OpenJDK 8 package) ───────────────────────────
FROM ${JDK_IMAGE} AS jdk
# Sources, demos and man pages are not needed to build or run code.
RUN rm -rf /opt/java/openjdk/src.zip /opt/java/openjdk/sample /opt/java/openjdk/demo /opt/java/openjdk/man

# ── Python environments ──────────────────────────────────────────────────
FROM ${PYTHON_IMAGE} AS python
# The service and its dependencies.
COPY codex/requirements.txt /tmp/requirements.txt
RUN python -m venv /opt/app-venv \
    && /opt/app-venv/bin/pip install --no-cache-dir --timeout 60 --retries 5 -r /tmp/requirements.txt
# SigV4 stdio proxy to the AgentCore Gateway, in its own venv so the
# service's ADOT auto-instrumentation and dependency pins never reach it.
RUN python -m venv /opt/mcp-proxy && /opt/mcp-proxy/bin/pip install --no-cache-dir mcp-proxy-for-aws==1.7.0

# ── runtime ──────────────────────────────────────────────────────────────
FROM ${PYTHON_IMAGE}
# Tools a coding agent uses on a typical (Java or Node) repository, plus
# checkers for shell scripts, sudoers (visudo) and logrotate configs, and gpg
# for verifying release signatures. No compiler toolchain (gcc): add
# build-essential here if a project needs native builds.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
         git ca-certificates curl wget ripgrep jq unzip zip xz-utils make procps less \
         openssl gnupg shellcheck sudo logrotate \
    && rm -rf /var/lib/apt/lists/*

COPY --from=jdk /opt/java/openjdk /opt/java/openjdk
COPY --from=fetch /out/maven /opt/maven
COPY --from=fetch /out/gradle /opt/gradle
COPY --from=fetch /out/node /usr/local/
COPY --from=fetch /out/gh /usr/local/libexec/gh
COPY --from=fetch /out/otelcol-contrib /usr/local/bin/otelcol-contrib
COPY --from=fetch /out/codex /out/codex-code-mode-host /usr/local/bin/
COPY --from=python /opt/app-venv /opt/app-venv
COPY --from=python /opt/mcp-proxy /opt/mcp-proxy

ENV PATH=/opt/app-venv/bin:/opt/java/openjdk/bin:/opt/maven/bin:/opt/gradle/bin:$PATH \
    JAVA_HOME=/opt/java/openjdk \
    MAVEN_HOME=/opt/maven \
    MAVEN_OPTS="-Dmaven.repo.local=/mnt/workspace/.m2/repository" \
    GRADLE_USER_HOME=/mnt/workspace/.gradle \
    BOTMUX_WORKSPACE=/mnt/workspace \
    CODEX_HOME=/mnt/workspace/.codex \
    BOTMUX_CODEX_CLI_VERSION=0.166.0 \
    HOME=/root \
    SHELL=/bin/bash \
    PYTHONUNBUFFERED=1 \
    BOTMUX_AGENT_KIND=codex \
    DOCKER_CONTAINER=1 \
    OTEL_PYTHON_STARLETTE_EXCLUDED_URLS=invocations,ping \
    OTEL_BAGGAGE_SPAN_ATTRIBUTE_KEYS=user.id,botmux.turn_id
# Maven's local repository and Gradle's caches live on the session volume, so
# dependencies survive instance restarts instead of being downloaded again.
# DOCKER_CONTAINER makes BedrockAgentCoreApp bind 0.0.0.0 even where /.dockerenv is absent.
# Codex runs with --dangerously-bypass-approvals-and-sandbox: on AgentCore
# Instances the session's EC2 instance is the isolation boundary.
# No HTTP server spans: the provider polls /invocations every second, so each
# turn is traced from its own root span instead (botmux_container/turn_trace.py).

WORKDIR /app
COPY common/botmux_container /app/botmux_container
COPY common/otel-collector-config.yaml common/entrypoint.sh /app/
COPY common/bin/botmux common/bin/mcp-proxy-lenient common/bin/git-credential-botmux common/bin/gh /usr/local/bin/
COPY codex/app.py codex/codex_driver.py /app/
# git (clone, fetch, push) and gh against github.com get the GitHub token;
# commits get a neutral author unless the repository sets its own.
RUN chmod +x /app/entrypoint.sh /usr/local/bin/botmux /usr/local/bin/git-credential-botmux /usr/local/bin/gh \
    && git config --system credential.https://github.com.helper botmux \
    && git config --system user.name "botmux agent" \
    && git config --system user.email "botmux-agent@noreply.invalid" \
    && printf '%s\n' '# Login shells (bash -l, which Codex uses) reset PATH in /etc/profile.' \
         'export PATH=/opt/java/openjdk/bin:/opt/maven/bin:/opt/gradle/bin:$PATH' > /etc/profile.d/botmux-toolchain.sh \
    && java -version && mvn -v && bash -lc 'java -version && mvn -v' >/dev/null \
    && node --version && npm --version && bash -lc 'node --version' >/dev/null \
    && /usr/local/libexec/gh/gh --version && codex --version && test -x /usr/local/bin/codex-code-mode-host

EXPOSE 8080
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["opentelemetry-instrument", "python", "app.py"]
