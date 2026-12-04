import { randomBytes } from 'node:crypto'
import { appendFile } from 'node:fs/promises'

const { CLOUDFLARE_API_TOKEN: token, GITHUB_ENV: envFile } = process.env
let accountId = process.env.CLOUDFLARE_ACCOUNT_ID
const apiRoot = 'https://api.cloudflare.com/client/v4'

async function request(path, body) {
	const response = await fetch(apiRoot + path, {
		method: body === undefined ? 'GET' : 'POST',
		headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(30000),
	})
	const data = await response.json().catch(() => null)
	if (!response.ok || data?.success !== true) {
		const codes = data?.errors?.map(error => error.code).join(', ') || 'none'
		const resource = path.replace(/\/accounts\/[0-9a-f]{32}/i, '/accounts/<account>')
		throw new Error(resource + ' returned HTTP ' + response.status + ' (Cloudflare codes: ' + codes + ')')
	}
	return data
}

async function listPages(path) {
	const items = []
	const separator = path.includes('?') ? '&' : '?'
	for (let page = 1; ; page += 1) {
		const data = await request(path + separator + 'page=' + page + '&per_page=50')
		items.push(...data.result)
		const totalPages = data.result_info?.total_pages
		const totalCount = data.result_info?.total_count
		if (typeof totalPages === 'number' && totalPages > 0) {
			if (page >= totalPages) break
		} else if (typeof totalCount === 'number' && totalCount > 0) {
			if (items.length >= totalCount || !data.result.length) break
		} else if (data.result.length < 50) {
			break
		}
	}
	return items
}

function findUnique(items, label, predicate) {
	const matches = items.filter(predicate)
	if (matches.length > 1) throw new Error('More than one matching ' + label)
	return matches[0]
}

async function getOrCreate(find, create) {
	const existing = await find()
	if (existing) return existing
	try {
		return await create()
	} catch (error) {
		const created = await find()
		if (created) return created
		throw error
	}
}

async function listBuckets(base) {
	const buckets = []
	let cursor = ''
	do {
		const query = cursor ? '?cursor=' + encodeURIComponent(cursor) : ''
		const data = await request(base + '/r2/buckets' + query)
		buckets.push(...data.result.buckets)
		cursor = data.result_info?.cursor
	} while (cursor)
	return buckets
}

if (!token || !envFile) {
	throw new Error('Expected the Cloudflare API token and GitHub Actions environment file.')
}

const photonApp = process.env.RECFLARE_PHOTON_REALTIME_APP_ID
if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(photonApp ?? '')) {
	throw new Error('Set RECFLARE_PHOTON_REALTIME_APP_ID to the ID of a Photon Realtime development app.')
}

if (!accountId) {
	const accounts = await listPages('/accounts')
	if (accounts.length !== 1) throw new Error('Set CLOUDFLARE_ACCOUNT_ID to select the intended Cloudflare account.')
	accountId = accounts[0].id
}
if (!/^[0-9a-f]{32}$/i.test(accountId)) throw new Error('Invalid Cloudflare account ID.')
console.log('::add-mask::' + accountId)

const base = '/accounts/' + accountId
const { result: { subdomain } } = await request(base + '/workers/subdomain')
if (!/^[a-z0-9][a-z0-9-]*$/.test(subdomain)) throw new Error('The Cloudflare account needs a workers.dev subdomain.')
const domain = process.env.RECFLARE_DOMAIN || subdomain + '.workers.dev'
if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]+$/i.test(domain)) {
	throw new Error('RECFLARE_DOMAIN must be a hostname without a scheme, port, or path.')
}
if (domain.endsWith('.workers.dev') && domain !== subdomain + '.workers.dev') {
	throw new Error('RECFLARE_DOMAIN does not match this account’s workers.dev subdomain.')
}

const useKvAssets = process.env.RECFLARE_ASSET_STORAGE === 'kv'
if (!useKvAssets) {
	let buckets
	try {
		buckets = await listBuckets(base)
	} catch (error) {
		throw new Error('R2 preflight failed. Check that R2 is enabled and the token can manage its buckets. ' + error.message)
	}
	for (const name of ['recflare-cdn', 'recflare-img']) {
		if (!buckets.some(bucket => bucket.name === name)) {
			await getOrCreate(async () => (await listBuckets(base)).find(bucket => bucket.name === name),
				async () => (await request(base + '/r2/buckets', { name })).result)
		}
	}
}

const d1Path = base + '/d1/database'
const database = await getOrCreate(
	async () => findUnique(await listPages(d1Path + '?name=recflare'), 'RecFlare database', entry => entry.name === 'recflare'),
	async () => (await request(d1Path, { name: 'recflare' })).result,
)
const kvPath = base + '/storage/kv/namespaces'
const namespaceTitles = ['RECFLARE_PLAYER_SETTINGS']
if (useKvAssets) namespaceTitles.push('RECFLARE_ASSET_CDN', 'RECFLARE_ASSET_IMAGES')
const kvIds = {}
for (const title of namespaceTitles) {
	const namespace = await getOrCreate(
		async () => findUnique(await listPages(kvPath), title + ' KV namespace', entry => entry.title === title),
		async () => (await request(kvPath, { title })).result,
	)
	kvIds[title] = namespace.id
}
const storesPath = base + '/secrets_store/stores'
const store = await getOrCreate(
	async () => findUnique(await listPages(storesPath), 'Cloudflare Secrets Store', entry => Boolean(entry.id)),
	async () => (await request(storesPath, { name: 'recflare' })).result,
)

const secretsPath = storesPath + '/' + store.id + '/secrets'
const existingNames = new Set((await listPages(secretsPath)).filter(entry => entry.status !== 'deleted').map(entry => entry.name))
// The optional voice, Discord, email signup, upload and AI features stay off for this setup.
// Their named bindings must still exist for Wrangler to deploy the upstream Worker configurations.
const required = [
	'JWT_SECRET', 'META_APP_SECRET', 'TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY',
	'DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'DISCORD_BOT_TOKEN', 'CLOUD_BUILD_KEY',
	'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'ROOMIE_KEY_ENCRYPTION_KEY',
]
const missing = required.filter(name => !existingNames.has(name))
if (missing.length) {
	await request(secretsPath, missing.map(name => ({
		name,
		value: name === 'JWT_SECRET' ? randomBytes(48).toString('base64url') : 'off',
		scopes: ['workers'],
	})))
}

await appendFile(envFile, [
	'CLOUDFLARE_ACCOUNT_ID=' + accountId,
	'RECFLARE_DOMAIN=' + domain,
	'RECFLARE_D1=' + database.uuid,
	'RECFLARE_KV=' + JSON.stringify(kvIds),
	'RECFLARE_SECRETS_STORE=' + store.id,
].join('\n') + '\n')
console.log('Cloudflare storage and binding resources are ready.')
