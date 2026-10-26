// AWS-backed implementations of the reaper's dependencies.
import { BedrockAgentCoreClient, DeleteCapacityProviderSessionCommand } from '@aws-sdk/client-bedrock-agentcore';
import { DescribeInstancesCommand, DescribeVolumesCommand, EC2Client } from '@aws-sdk/client-ec2';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const CP_TAG = 'bedrock-agentcore:capacity-provider-id';

export function dynamoLedger({ table, region }) {
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const set = async (runtimeSessionId, values, condition) => {
    const names = {};
    const vals = {};
    const sets = Object.entries({ ...values, updatedAt: new Date().toISOString() }).map(([k, v], i) => {
      names[`#k${i}`] = k;
      vals[`:v${i}`] = v;
      return `#k${i} = :v${i}`;
    });
    await doc.send(new UpdateCommand({
      TableName: table,
      Key: { runtimeSessionId },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: { ...names, ...condition?.names },
      ExpressionAttributeValues: { ...vals, ...condition?.values },
      ...(condition ? { ConditionExpression: condition.expression } : {}),
    }));
  };
  return {
    async *scan() {
      let ExclusiveStartKey;
      do {
        const page = await doc.send(new ScanCommand({ TableName: table, ExclusiveStartKey, ConsistentRead: true }));
        yield* page.Items ?? [];
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
    },
    async claimForDeletion(runtimeSessionId, closedAt) {
      try {
        await set(runtimeSessionId, { status: 'deleting' }, {
          expression: '#s = :closed AND #c = :closedAt',
          names: { '#s': 'status', '#c': 'closedAt' },
          values: { ':closed': 'closed', ':closedAt': closedAt },
        });
        return true;
      } catch (error) {
        if (error?.name === 'ConditionalCheckFailedException') return false;
        throw error;
      }
    },
    async releaseClaim(runtimeSessionId) {
      await set(runtimeSessionId, { status: 'closed' }, {
        expression: '#s = :deleting', names: { '#s': 'status' }, values: { ':deleting': 'deleting' },
      });
    },
    async markDeleted(runtimeSessionId, reason) {
      await set(runtimeSessionId, { status: 'deleted', deletedAt: new Date().toISOString(), deletedReason: reason });
    },
  };
}

export function agentcoreSessions({ region }) {
  const client = new BedrockAgentCoreClient({ region });
  return {
    async deleteSession({ capacityProviderId, runtimeSessionId }) {
      await client.send(new DeleteCapacityProviderSessionCommand({ capacityProviderId, sessionId: runtimeSessionId }));
    },
  };
}

export function managedEc2({ region }) {
  const client = new EC2Client({ region });
  const filters = cpIds => [{ Name: `tag:${CP_TAG}`, Values: cpIds }];
  return {
    async managedInstances(cpIds) {
      const out = [];
      let NextToken;
      do {
        const page = await client.send(new DescribeInstancesCommand({
          IncludeManagedResources: true, NextToken,
          Filters: [...filters(cpIds), { Name: 'instance-state-name', Values: ['pending', 'running', 'stopping', 'stopped'] }],
        }));
        for (const r of page.Reservations ?? []) out.push(...(r.Instances ?? []));
        NextToken = page.NextToken;
      } while (NextToken);
      return out;
    },
    async managedVolumes(cpIds) {
      const out = [];
      let NextToken;
      do {
        const page = await client.send(new DescribeVolumesCommand({ IncludeManagedResources: true, NextToken, Filters: filters(cpIds) }));
        out.push(...(page.Volumes ?? []));
        NextToken = page.NextToken;
      } while (NextToken);
      return out;
    },
  };
}
