import { QdrantClient } from '@qdrant/js-client-rest';

interface QdrantOptions {
  url: string;
  apiKey?: string;
  timeoutMs: number;
}

export function createQdrantClient(options: QdrantOptions): QdrantClient {
  return new QdrantClient({
    url: options.url,
    apiKey: options.apiKey,
    timeout: options.timeoutMs,
    // Versions are pinned in docker-compose; reachability is checked explicitly instead.
    checkCompatibility: false,
  });
}

export async function assertQdrantReachable(client: QdrantClient, url: string): Promise<void> {
  try {
    await client.getCollections();
  } catch (e) {
    throw new Error(
      `Qdrant is not reachable at ${url} (${(e as Error).message}). Start it with "npm run infra:up".`,
    );
  }
}
