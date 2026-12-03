import { randomBytes } from 'node:crypto';
import type { QdrantClient } from '@qdrant/js-client-rest';
import {
  buildCollectionName,
  DENSE_VECTOR,
  DISTANCE,
  isBuildCollectionName,
  KEYWORD_INDEXES,
  SPARSE_MODIFIER,
  SPARSE_VECTOR,
} from '../knowledge/index-contract.js';

async function createCollection(client: QdrantClient, name: string, dimension: number): Promise<void> {
  await client.createCollection(name, {
    vectors: { [DENSE_VECTOR]: { size: dimension, distance: DISTANCE } },
    sparse_vectors: { [SPARSE_VECTOR]: { modifier: SPARSE_MODIFIER } },
  });
  for (const field of KEYWORD_INDEXES) {
    await client.createPayloadIndex(name, { field_name: field, field_schema: 'keyword', wait: true });
  }
}

export async function collectionExists(client: QdrantClient, name: string): Promise<boolean> {
  return (await client.collectionExists(name)).exists;
}

/** Collection an alias points at, or undefined when `name` is not an alias. */
export async function aliasTarget(client: QdrantClient, name: string): Promise<string | undefined> {
  const { aliases } = await client.getAliases();
  return aliases.find((a) => a.alias_name === name)?.collection_name;
}

/**
 * Collection behind a public name: the alias target, or the name itself for an index built before
 * aliases were introduced. Undefined when there is nothing to read.
 */
/**
 * The collection name before it followed the site id. Read only as a fallback: when the configured name
 * is the unset default and does not exist, but an index under this name does (see configuredCollection).
 */
export const LEGACY_COLLECTION = 'minoru_knowledge';

/**
 * The collection to use: the configured name, or LEGACY_COLLECTION when the configured name is the
 * built-in default, has no collection, and the legacy one exists, so an installation indexed before the
 * rename keeps working. `legacy` tells the caller to log it.
 */
export async function configuredCollection(client: QdrantClient, name: string, defaultName: string): Promise<{ name: string; legacy: boolean }> {
  if (name !== defaultName || (await resolveCollection(client, name))) return { name, legacy: false };
  return (await resolveCollection(client, LEGACY_COLLECTION)) ? { name: LEGACY_COLLECTION, legacy: true } : { name, legacy: false };
}

export async function resolveCollection(client: QdrantClient, name: string): Promise<string | undefined> {
  const target = await aliasTarget(client, name);
  if (target) return target;
  return (await collectionExists(client, name)) ? name : undefined;
}

/** Empty collection to build a fresh index into, before the public name is moved onto it. */
export async function createBuildCollection(client: QdrantClient, base: string, dimension: number): Promise<string> {
  // Never reuse a name. Timestamps alone collide when two builds start in the same second, and
  // dropping the collision would delete whatever the public name currently points at.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const name = buildCollectionName(base, new Date(), randomBytes(3).toString('hex'));
    if (!(await collectionExists(client, name))) {
      await createCollection(client, name, dimension);
      return name;
    }
  }
  throw new Error(`Cannot find an unused build name for "${base}"`);
}

/**
 * Build collections left behind by a run that was killed before it could promote or clean up.
 * The alias target is never touched.
 */
export async function removeStaleBuilds(client: QdrantClient, base: string): Promise<string[]> {
  const current = await aliasTarget(client, base);
  const { collections } = await client.getCollections();
  const stale = collections.map((c) => c.name).filter((name) => name !== current && isBuildCollectionName(base, name));
  for (const name of stale) await client.deleteCollection(name);
  return stale;
}

/**
 * Publishes a finished build under the public name and drops the one it replaces. Qdrant applies
 * alias actions atomically, so a search either sees the old index or the new one, never a
 * half-built collection.
 */
export async function promoteCollection(client: QdrantClient, base: string, target: string): Promise<void> {
  const previous = await aliasTarget(client, base);
  // An alias cannot share a name with a collection, so an index built before aliases has to go
  // first. That is the only moment the public name is unavailable, and only once per installation.
  if (!previous && (await collectionExists(client, base))) await client.deleteCollection(base);
  await client.updateCollectionAliases({
    actions: [
      ...(previous ? [{ delete_alias: { alias_name: base } }] : []),
      { create_alias: { collection_name: target, alias_name: base } },
    ],
  });
  if (previous && previous !== target) await client.deleteCollection(previous);
}

/**
 * Removes the published index, its alias and any leftover builds. Deleting by the public name alone
 * is not enough: Qdrant ignores a delete addressed to an alias and reports success.
 */
export async function dropCollection(client: QdrantClient, base: string): Promise<string[]> {
  const target = await aliasTarget(client, base);
  const removed = await removeStaleBuilds(client, base);
  if (target) {
    await client.updateCollectionAliases({ actions: [{ delete_alias: { alias_name: base } }] });
    await client.deleteCollection(target);
    removed.push(target);
  } else if (await collectionExists(client, base)) {
    await client.deleteCollection(base);
    removed.push(base);
  }
  return removed;
}

/**
 * Checks that an existing collection has the layout this code writes and queries. A missing keyword
 * index is added (filters still work without it, only slower, and adding one is safe on a serving
 * collection); a wrong vector layout or an index of another type is an error that needs a rebuild.
 */
async function assertLayout(client: QdrantClient, collection: string, publicName: string, dimension: number): Promise<void> {
  const info = await client.getCollection(collection);
  const vectors = info.config.params.vectors as Record<string, { size?: number; distance?: string }> | undefined;
  const sparse = info.config.params.sparse_vectors as Record<string, { modifier?: string }> | undefined;
  const dense = vectors?.[DENSE_VECTOR];
  const lexical = sparse?.[SPARSE_VECTOR];
  const ok =
    dense !== undefined && dense.size === dimension && dense.distance === DISTANCE && lexical?.modifier === SPARSE_MODIFIER;
  if (!ok) {
    throw new Error(
      `Collection "${publicName}" was built with a different vector layout (expected a ${dimension}-dim ` +
        `"${DENSE_VECTOR}" vector with ${DISTANCE} distance and a "${SPARSE_VECTOR}" sparse vector with the ` +
        `"${SPARSE_MODIFIER}" modifier; found size=${dense?.size ?? 'none'}, distance=${dense?.distance ?? 'none'}, ` +
        `sparse=${lexical ? `modifier ${lexical.modifier ?? 'none'}` : 'missing'}). Run "npm run knowledge:index" to rebuild it.`,
    );
  }
  const schema = (info.payload_schema ?? {}) as Record<string, { data_type?: string }>;
  const wrong = KEYWORD_INDEXES.filter((field) => schema[field] && schema[field].data_type !== 'keyword');
  if (wrong.length) {
    throw new Error(
      `Collection "${publicName}" indexes ${wrong.map((f) => `"${f}" as ${schema[f]!.data_type}`).join(', ')} ` +
        'instead of keyword. Run "npm run knowledge:index" to rebuild it.',
    );
  }
  for (const field of KEYWORD_INDEXES.filter((f) => !schema[f])) {
    await client.createPayloadIndex(collection, { field_name: field, field_schema: 'keyword', wait: true });
  }
}

/** Creates the collection if missing; fails if the existing one has a different vector layout. */
export async function ensureCollection(client: QdrantClient, name: string, dimension: number): Promise<void> {
  const collection = await resolveCollection(client, name);
  if (collection) {
    await assertLayout(client, collection, name, dimension);
    return;
  }
  // First run: build under a versioned name and publish it through the alias right away, so
  // later full re-indexes can swap without downtime.
  await promoteCollection(client, name, await createBuildCollection(client, name, dimension));
}
