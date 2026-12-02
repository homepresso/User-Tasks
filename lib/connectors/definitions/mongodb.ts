import type { ConnectorDefinition } from '../registry'

export const mongodbConnector: ConnectorDefinition = {
  key: 'mongodb',
  name: 'MongoDB',
  description: 'Connect to MongoDB — query, insert, update, delete documents and run aggregations',
  category: 'database',
  icon: 'Leaf',
  color: '#47A248',
  docsUrl: 'https://www.mongodb.com/docs/drivers/node/current/connect/',
  fields: [
    {
      key: 'connection_string',
      label: 'Connection String',
      type: 'text',
      placeholder: 'mongodb+srv://cluster0.xxxxx.mongodb.net',
      required: true,
      validation: { type: 'mongo_connection' },
      helpText: 'MongoDB connection URI without credentials (put them below). Replica sets: mongodb://host1:27017,host2:27017/?replicaSet=rs0',
      setupHint: 'Self-hosted: needs the optional mongodb package (npm install mongodb, then rebuild; Docker: build with INCLUDE_OPTIONAL_DB_DRIVERS=true). See /docs/self-hosting/optional-drivers.',
    },
    {
      key: 'database',
      label: 'Database Name',
      type: 'text',
      placeholder: 'myapp',
      required: true,
    },
  ],
  credentialFields: [
    {
      key: 'username',
      label: 'Username',
      type: 'text',
      required: true,
    },
    {
      key: 'password',
      label: 'Password',
      type: 'password',
      required: true,
    },
  ],
  referenceTemplates: [
    {
      key: 'find',
      risk: 'read',
      name: 'Find Documents',
      description: 'Query documents from a collection with filter, projection, and pagination',
      method: 'POST',
      pathTemplate: '/_internal/db/query',
      headers: { 'Content-Type': 'application/json' },
      bodyTemplate: JSON.stringify({ operation: 'find', collection: '{{collection}}', filter: '{{filter}}', projection: '{{projection}}', sort: '{{sort}}', limit: '{{limit}}', skip: '{{skip}}' }),
      inputs: [
        { name: 'collection', type: 'string', required: true, description: 'Collection name' },
        { name: 'filter', type: 'string', required: false, description: 'JSON filter query (e.g. {"status": "active"})', defaultValue: '{}' },
        { name: 'projection', type: 'string', required: false, description: 'Fields to include/exclude (e.g. {"name": 1, "email": 1})', defaultValue: '' },
        { name: 'sort', type: 'string', required: false, description: 'Sort order (e.g. {"createdAt": -1})', defaultValue: '' },
        { name: 'limit', type: 'number', required: false, description: 'Max documents to return', defaultValue: '100' },
        { name: 'skip', type: 'number', required: false, description: 'Documents to skip', defaultValue: '0' },
      ],
      outputs: [
        { name: 'documents', type: 'array' },
        { name: 'count', type: 'number' },
      ],
    },
    {
      key: 'find_one',
      risk: 'read',
      name: 'Find One Document',
      description: 'Retrieve a single document by filter or ID',
      method: 'POST',
      pathTemplate: '/_internal/db/query',
      headers: { 'Content-Type': 'application/json' },
      bodyTemplate: JSON.stringify({ operation: 'findOne', collection: '{{collection}}', filter: '{{filter}}' }),
      inputs: [
        { name: 'collection', type: 'string', required: true, description: 'Collection name' },
        { name: 'filter', type: 'string', required: true, description: 'JSON filter (e.g. {"_id": "abc123"} or {"email": "user@example.com"})' },
      ],
      outputs: [
        { name: 'document', type: 'object' },
      ],
    },
    {
      key: 'insert_one',
      risk: 'write',
      name: 'Insert Document',
      description: 'Insert a single document into a collection',
      method: 'POST',
      pathTemplate: '/_internal/db/execute',
      headers: { 'Content-Type': 'application/json' },
      bodyTemplate: JSON.stringify({ operation: 'insertOne', collection: '{{collection}}', document: '{{document}}' }),
      inputs: [
        { name: 'collection', type: 'string', required: true, description: 'Collection name' },
        { name: 'document', type: 'string', required: true, description: 'JSON document to insert' },
      ],
      outputs: [
        { name: 'insertedId', type: 'string' },
        { name: 'acknowledged', type: 'boolean' },
      ],
    },
    {
      key: 'insert_many',
      risk: 'write',
      name: 'Insert Many Documents',
      description: 'Insert multiple documents into a collection',
      method: 'POST',
      pathTemplate: '/_internal/db/execute',
      headers: { 'Content-Type': 'application/json' },
      bodyTemplate: JSON.stringify({ operation: 'insertMany', collection: '{{collection}}', documents: '{{documents}}' }),
      inputs: [
        { name: 'collection', type: 'string', required: true, description: 'Collection name' },
        { name: 'documents', type: 'string', required: true, description: 'JSON array of documents to insert' },
      ],
      outputs: [
        { name: 'insertedIds', type: 'array' },
        { name: 'insertedCount', type: 'number' },
      ],
    },
    {
      key: 'update_one',
      risk: 'write',
      name: 'Update Document',
      description: 'Update a single document matching a filter',
      method: 'POST',
      pathTemplate: '/_internal/db/execute',
      headers: { 'Content-Type': 'application/json' },
      bodyTemplate: JSON.stringify({ operation: 'updateOne', collection: '{{collection}}', filter: '{{filter}}', update: '{{update}}' }),
      inputs: [
        { name: 'collection', type: 'string', required: true, description: 'Collection name' },
        { name: 'filter', type: 'string', required: true, description: 'JSON filter to match document (e.g. {"_id": "abc123"})' },
        { name: 'update', type: 'string', required: true, description: 'Update operations (e.g. {"$set": {"status": "closed"}})' },
      ],
      outputs: [
        { name: 'matchedCount', type: 'number' },
        { name: 'modifiedCount', type: 'number' },
      ],
    },
    {
      key: 'update_many',
      risk: 'write',
      name: 'Update Many Documents',
      description: 'Update all documents matching a filter',
      method: 'POST',
      pathTemplate: '/_internal/db/execute',
      headers: { 'Content-Type': 'application/json' },
      bodyTemplate: JSON.stringify({ operation: 'updateMany', collection: '{{collection}}', filter: '{{filter}}', update: '{{update}}', allow_all: '{{allow_all}}' }),
      inputs: [
        { name: 'collection', type: 'string', required: true, description: 'Collection name' },
        { name: 'filter', type: 'string', required: true, description: 'JSON filter' },
        { name: 'update', type: 'string', required: true, description: 'Update operations (e.g. {"$set": {"status": "closed"}})' },
        { name: 'allow_all', type: 'string', required: false, description: 'Set to true to allow an empty filter ({}) that updates every document', defaultValue: 'false' },
      ],
      outputs: [
        { name: 'matchedCount', type: 'number' },
        { name: 'modifiedCount', type: 'number' },
      ],
    },
    {
      key: 'delete_one',
      risk: 'destructive',
      name: 'Delete Document',
      description: 'Delete a single document matching a filter',
      method: 'POST',
      pathTemplate: '/_internal/db/execute',
      headers: { 'Content-Type': 'application/json' },
      bodyTemplate: JSON.stringify({ operation: 'deleteOne', collection: '{{collection}}', filter: '{{filter}}' }),
      inputs: [
        { name: 'collection', type: 'string', required: true, description: 'Collection name' },
        { name: 'filter', type: 'string', required: true, description: 'JSON filter to match document' },
      ],
      outputs: [
        { name: 'deletedCount', type: 'number' },
      ],
    },
    {
      key: 'delete_many',
      risk: 'destructive',
      name: 'Delete Many Documents',
      description: 'Delete all documents matching a filter',
      method: 'POST',
      pathTemplate: '/_internal/db/execute',
      headers: { 'Content-Type': 'application/json' },
      bodyTemplate: JSON.stringify({ operation: 'deleteMany', collection: '{{collection}}', filter: '{{filter}}', allow_all: '{{allow_all}}' }),
      inputs: [
        { name: 'collection', type: 'string', required: true, description: 'Collection name' },
        { name: 'filter', type: 'string', required: true, description: 'JSON filter (an empty filter {} is refused unless allow_all is true)' },
        { name: 'allow_all', type: 'string', required: false, description: 'Set to true to allow an empty filter ({}) that deletes every document', defaultValue: 'false' },
      ],
      outputs: [
        { name: 'deletedCount', type: 'number' },
      ],
    },
    {
      // No risk on purpose: the statement is the caller's, so the executor classifies each one
      // (read-only callers get a single read; see __tests__/connector-template-risk.test.ts).
      key: 'aggregate',
      name: 'Run Aggregation',
      description: 'Execute a MongoDB aggregation pipeline',
      method: 'POST',
      pathTemplate: '/_internal/db/query',
      headers: { 'Content-Type': 'application/json' },
      bodyTemplate: JSON.stringify({ operation: 'aggregate', collection: '{{collection}}', pipeline: '{{pipeline}}' }),
      inputs: [
        { name: 'collection', type: 'string', required: true, description: 'Collection name' },
        { name: 'pipeline', type: 'string', required: true, description: 'JSON array of aggregation stages (e.g. [{"$match": {...}}, {"$group": {...}}])' },
      ],
      outputs: [
        { name: 'documents', type: 'array' },
        { name: 'count', type: 'number' },
      ],
    },
    {
      key: 'list_collections',
      risk: 'read',
      name: 'List Collections',
      description: 'List all collections in the database',
      method: 'POST',
      pathTemplate: '/_internal/db/query',
      headers: { 'Content-Type': 'application/json' },
      bodyTemplate: JSON.stringify({ operation: 'listCollections' }),
      inputs: [],
      outputs: [
        { name: 'collections', type: 'array' },
        { name: 'count', type: 'number' },
      ],
    },
    {
      key: 'count',
      risk: 'read',
      name: 'Count Documents',
      description: 'Count documents matching a filter',
      method: 'POST',
      pathTemplate: '/_internal/db/query',
      headers: { 'Content-Type': 'application/json' },
      bodyTemplate: JSON.stringify({ operation: 'countDocuments', collection: '{{collection}}', filter: '{{filter}}' }),
      inputs: [
        { name: 'collection', type: 'string', required: true, description: 'Collection name' },
        { name: 'filter', type: 'string', required: false, description: 'JSON filter (empty = count all)', defaultValue: '{}' },
      ],
      outputs: [
        { name: 'count', type: 'number' },
      ],
    },
  ],
  buildIntegrationConfig: (config, credentials) => {
    // Credentials typed into the URI are moved to auth_config (encrypted),
    // never kept in base_url / headers (plaintext, shown in the UI).
    const split = splitMongoUri(String(config.connection_string || ''))
    return {
      base_url: split.uri,
      auth_type: 'basic',
      auth_config: {
        username: credentials.username || split.username || '',
        password: credentials.password || split.password || '',
      },
      headers: {
        _executor: 'database',
        db_type: 'mongodb',
        connection_string: split.uri,
        database: config.database,
      },
    }
  },
  upgradeIntegrationConfig: (stored) => {
    const headers = stored?.headers ?? {}
    const raw = String(headers.connection_string || stored?.base_url || '')
    const split = splitMongoUri(raw)
    if (!split.username && !split.password) return stored
    const auth = stored?.auth_config ?? {}
    return {
      ...stored,
      base_url: split.uri,
      headers: { ...headers, connection_string: split.uri },
      auth_config: {
        ...auth,
        username: auth.username || split.username || '',
        password: auth.password || split.password || '',
      },
    }
  },
}

/** Split userinfo out of a mongodb:// URI (decoded). */
export function splitMongoUri(uri: string): { uri: string; username?: string; password?: string } {
  const m = /^(mongodb(?:\+srv)?:\/\/)(?:([^@/]*)@)?(.*)$/i.exec(uri.trim())
  if (!m) return { uri }
  const [, scheme, userinfo, rest] = m
  if (!userinfo) return { uri: `${scheme}${rest}` }
  const idx = userinfo.indexOf(':')
  const dec = (s: string) => { try { return decodeURIComponent(s) } catch { return s } }
  return {
    uri: `${scheme}${rest}`,
    username: dec(idx >= 0 ? userinfo.slice(0, idx) : userinfo),
    password: idx >= 0 ? dec(userinfo.slice(idx + 1)) : undefined,
  }
}
