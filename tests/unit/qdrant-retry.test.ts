import { describe, expect, it } from 'vitest';
import type { QdrantClient } from '@qdrant/js-client-rest';
import { KnowledgeRepository, retryOnce, type KnowledgePoint } from '../../src/qdrant/repository.js';

describe('retryOnce', () => {
  it('retries a dropped connection and returns the second result', async () => {
    let calls = 0;
    const result = await retryOnce(async () => {
      calls++;
      if (calls === 1) throw new Error('connect ECONNREFUSED 127.0.0.1:6333');
      return 'ok';
    }, 1);
    expect([calls, result]).toEqual([2, 'ok']);
  });

  it('does not retry a real error', async () => {
    let calls = 0;
    await expect(
      retryOnce(async () => {
        calls++;
        throw new Error('Collection not found');
      }, 1),
    ).rejects.toThrow('Collection not found');
    expect(calls).toBe(1);
  });
});

/**
 * A full rebuild once shipped an index missing nine documents because a blip during upsert was
 * fatal for that document: only reads were retried. Point ids are deterministic, so resending is safe.
 */
describe('KnowledgeRepository survives a blip', () => {
  const point = (id: string): KnowledgePoint => ({
    id,
    vector: { dense: [0, 0, 0, 1], sparse: { indices: [1], values: [1] } },
    payload: {
      text: 't', title: 't', source: '/t/', source_type: 'page', language: 'uk', chunk_index: 0,
      chunk_count: 1, document_id: 'doc', updated_at: '', indexed_at: '', content_hash: 'h',
      contract_search: 's', contract_build: 'b',
    },
  });

  const flaky = (failOn: string) => {
    const calls: Record<string, number> = { upsert: 0, delete: 0, count: 0 };
    const blip = (name: string) => {
      calls[name] = (calls[name] ?? 0) + 1;
      if (name === failOn && calls[name] === 1) throw new Error('socket hang up');
    };
    return {
      calls,
      client: {
        upsert: async () => { blip('upsert'); return { status: 'ok' }; },
        delete: async () => { blip('delete'); return { status: 'ok' }; },
        count: async () => { blip('count'); return { count: 3 }; },
      } as unknown as QdrantClient,
    };
  };

  it('retries an upsert that was cut off', async () => {
    const { client, calls } = flaky('upsert');
    await new KnowledgeRepository(client, 'c').upsert([point('11111111-1111-5111-8111-111111111111')]);
    expect(calls.upsert).toBe(2);
  });

  it('retries pruning stale chunks', async () => {
    const { client, calls } = flaky('delete');
    await new KnowledgeRepository(client, 'c').deleteStaleChunks('doc', 'hash');
    expect(calls.delete).toBe(2);
  });

  it('retries counting points', async () => {
    const { client, calls } = flaky('count');
    expect(await new KnowledgeRepository(client, 'c').countPoints()).toBe(3);
    expect(calls.count).toBe(2);
  });

  it('still gives up on a real error', async () => {
    const client = { upsert: async () => { throw new Error('Wrong vector size'); } } as unknown as QdrantClient;
    await expect(new KnowledgeRepository(client, 'c').upsert([point('22222222-2222-5222-8222-222222222222')]))
      .rejects.toThrow('Wrong vector size');
  });
});
