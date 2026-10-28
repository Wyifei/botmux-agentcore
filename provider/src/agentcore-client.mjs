// Thin wrapper over the AgentCore data plane used by the provider.
// Tests substitute an object with the same three methods.
import {
  BedrockAgentCoreClient,
  DeleteCapacityProviderSessionCommand,
  InvokeAgentRuntimeCommand,
  StopRuntimeSessionCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { refreshingCredentials } from './credentials.mjs';

/** A container op that answered with `{ ok: false }`. */
export class ContainerOpError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

/** Region of an AgentCore ARN (sessions keep working after the bot moves region). */
export function regionOf(arn, fallback) {
  const parts = String(arn ?? '').split(':');
  return parts[0] === 'arn' && parts[3] ? parts[3] : fallback;
}

export class AgentCoreClient {
  constructor({ region, requestTimeoutMs = 300_000 }) {
    this.region = region;
    this.requestTimeoutMs = requestTimeoutMs;
    this.clients = new Map();
  }

  /** One SDK client per region: a session talks to the region its runtime lives in. */
  clientFor(arn) {
    const region = regionOf(arn, this.region);
    if (!this.clients.has(region)) {
      this.clients.set(region, new BedrockAgentCoreClient({
        region,
        credentials: refreshingCredentials(),
        maxAttempts: 1,
        // A cold `hello` provisions an EC2 instance (~55–100s, spike S1/S8b).
        requestHandler: new NodeHttpHandler({ requestTimeout: this.requestTimeoutMs, connectionTimeout: 30_000 }),
      }));
    }
    return this.clients.get(region);
  }

  /** Invoke one container op. Resolves the `{ ok: true, ... }` body. */
  async invoke({ runtimeArn, qualifier, runtimeSessionId, runtimeUserId }, payload) {
    const response = await this.clientFor(runtimeArn).send(new InvokeAgentRuntimeCommand({
      agentRuntimeArn: runtimeArn,
      qualifier,
      runtimeSessionId,
      // With SigV4 inbound auth the runtime only mints a workload access
      // token (needed by the container to read Identity) when a user id is set.
      ...(runtimeUserId ? { runtimeUserId } : {}),
      contentType: 'application/json',
      accept: 'application/json',
      payload: new TextEncoder().encode(JSON.stringify(payload)),
    }));
    const text = await response.response.transformToString();
    const body = JSON.parse(text);
    if (!body || body.ok !== true) {
      const error = body?.error ?? {};
      throw new ContainerOpError(error.code ?? 'container_error', error.message ?? text.slice(0, 500));
    }
    return body;
  }

  async stopSession({ runtimeArn, qualifier, runtimeSessionId }) {
    await this.clientFor(runtimeArn).send(new StopRuntimeSessionCommand({ agentRuntimeArn: runtimeArn, qualifier, runtimeSessionId }));
  }

  async deleteSession({ runtimeArn, capacityProviderId, runtimeSessionId }) {
    await this.clientFor(runtimeArn).send(new DeleteCapacityProviderSessionCommand({ capacityProviderId, sessionId: runtimeSessionId }));
  }
}
