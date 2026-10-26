// Thin wrapper over the AgentCore data plane used by the provider.
// Tests substitute an object with the same three methods.
import {
  BedrockAgentCoreClient,
  DeleteCapacityProviderSessionCommand,
  InvokeAgentRuntimeCommand,
  StopRuntimeSessionCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { NodeHttpHandler } from '@smithy/node-http-handler';

/** A container op that answered with `{ ok: false }`. */
export class ContainerOpError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export class AgentCoreClient {
  constructor({ region, requestTimeoutMs = 300_000 }) {
    this.client = new BedrockAgentCoreClient({
      region,
      maxAttempts: 1,
      // A cold `hello` provisions an EC2 instance (~55–100s, spike S1/S8b).
      requestHandler: new NodeHttpHandler({ requestTimeout: requestTimeoutMs, connectionTimeout: 30_000 }),
    });
  }

  /** Invoke one container op. Resolves the `{ ok: true, ... }` body. */
  async invoke({ runtimeArn, qualifier, runtimeSessionId, runtimeUserId }, payload) {
    const response = await this.client.send(new InvokeAgentRuntimeCommand({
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
    await this.client.send(new StopRuntimeSessionCommand({ agentRuntimeArn: runtimeArn, qualifier, runtimeSessionId }));
  }

  async deleteSession({ capacityProviderId, runtimeSessionId }) {
    await this.client.send(new DeleteCapacityProviderSessionCommand({ capacityProviderId, sessionId: runtimeSessionId }));
  }
}
