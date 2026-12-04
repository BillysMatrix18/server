import { createMiddleware } from 'hono/factory'

import type { HonoApp } from '../types'

const MAX_ASSET_BYTES = 20 * 1024 * 1024

type AssetMetadata = {
	size: number
	checksum: string
	uploaded: string
	headers: [string, string][]
	customMetadata?: Record<string, string>
}

function responseHeaders(value: R2HTTPMetadata | Headers | undefined): Headers {
	if (value instanceof Headers) return value
	const headers = new Headers()
	if (value?.contentType) headers.set('content-type', value.contentType)
	if (value?.cacheControl) headers.set('cache-control', value.cacheControl)
	if (value?.contentLanguage) headers.set('content-language', value.contentLanguage)
	if (value?.contentDisposition) headers.set('content-disposition', value.contentDisposition)
	if (value?.contentEncoding) headers.set('content-encoding', value.contentEncoding)
	if (value?.cacheExpiry) headers.set('expires', value.cacheExpiry.toUTCString())
	return headers
}

function hex(bytes: Uint8Array): string {
	return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
}

function assetObject(key: string, metadata: AssetMetadata): R2Object {
	const headers = new Headers(metadata.headers)
	const sha256 = Uint8Array.from(atob(metadata.checksum), value => value.charCodeAt(0)).buffer
	const etag = hex(new Uint8Array(sha256))
	return {
		key, etag, httpEtag: '"' + etag + '"', version: etag,
		size: metadata.size, uploaded: new Date(metadata.uploaded), storageClass: 'Standard',
		httpMetadata: {
			contentType: headers.get('content-type') ?? undefined,
			cacheControl: headers.get('cache-control') ?? undefined,
			contentLanguage: headers.get('content-language') ?? undefined,
			contentDisposition: headers.get('content-disposition') ?? undefined,
			contentEncoding: headers.get('content-encoding') ?? undefined,
			cacheExpiry: headers.has('expires') ? new Date(headers.get('expires')!) : undefined,
		},
		customMetadata: metadata.customMetadata,
		checksums: { sha256, toJSON: () => ({ sha256: etag }) },
		writeHttpMetadata: (target: Headers) => headers.forEach((value, name) => target.set(name, value)),
	}
}

/** Match the single byte ranges used by the existing image and CDN Workers. */
function requestedRange(headers: Headers, size: number): { offset: number; length: number } | undefined {
	const header = headers.get('range')
	if (!header?.startsWith('bytes=') || !size) return
	const match = /^bytes=(\d*)-(\d*)$/.exec(header)
	if (!match || (!match[1] && !match[2])) return { offset: 0, length: size }
	if (!match[1]) {
		const length = Math.min(Number(match[2]), size)
		return length ? { offset: size - length, length } : { offset: 0, length: size }
	}
	const offset = Number(match[1])
	const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
	return offset <= end ? { offset, length: end - offset + 1 } : { offset: 0, length: size }
}

function hasMatchingEtag(condition: R2GetOptions['onlyIf'], object: R2Object): boolean {
	const value = condition instanceof Headers ? condition.get('if-none-match') : condition?.etagDoesNotMatch
	return value?.split(',').some(part => {
		const tag = part.trim().replace(/^W\//, '').replace(/^"|"$/g, '')
		return tag === '*' || tag === object.etag
	}) ?? false
}

function kvAssetBucket(namespace: KVNamespace) {
	return {
		async head(key: string): Promise<R2Object | null> {
			const { value, metadata } = await namespace.getWithMetadata<AssetMetadata>(key, 'stream')
			await value?.cancel()
			return value && metadata ? assetObject(key, metadata) : null
		},

		async get(key: string, options?: R2GetOptions): Promise<R2Object | R2ObjectBody | null> {
			const { value, metadata } = await namespace.getWithMetadata<AssetMetadata>(key, 'arrayBuffer')
			if (!value || !metadata) return null
			const object = assetObject(key, metadata)
			if (hasMatchingEtag(options?.onlyIf, object)) return object
			const range = options?.range instanceof Headers ? requestedRange(options.range, metadata.size) : undefined
			const bytes = range ? value.slice(range.offset, range.offset + range.length) : value
			const response = new Response(bytes)
			return {
				...object, range, body: response.body!, writeHttpMetadata: object.writeHttpMetadata,
				get bodyUsed() { return response.bodyUsed },
				arrayBuffer: () => response.arrayBuffer(),
				bytes: () => response.bytes(),
				blob: () => response.blob(),
				json: async <T>() => (await response.json()) as T,
				text: () => response.text(),
			}
		},

		async put(key: string, value: Parameters<R2Bucket['put']>[1], options?: R2PutOptions): Promise<R2Object> {
			const bytes = await new Response(value as BodyInit).arrayBuffer()
			if (bytes.byteLength > MAX_ASSET_BYTES) throw new Error('KV asset exceeds the 20 MiB upload limit.')
			const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
			const checksum = btoa(String.fromCharCode(...hash))
			if (options?.sha256) {
				const suppliedHash = options.sha256
				const toBytes = (value: ArrayBuffer | ArrayBufferView) =>
					ArrayBuffer.isView(value)
						? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
						: new Uint8Array(value)
				const supplied = typeof suppliedHash === 'string'
					? suppliedHash.toLowerCase()
					: hex(toBytes(suppliedHash))
				const actual = hex(hash)
				if (supplied !== actual) throw new Error('Asset SHA-256 checksum does not match.')
			}
			const metadata: AssetMetadata = {
				size: bytes.byteLength, checksum, uploaded: new Date().toISOString(),
				headers: Array.from(responseHeaders(options?.httpMetadata).entries()),
				customMetadata: options?.customMetadata,
			}
			await namespace.put(key, bytes, { metadata })
			return assetObject(key, metadata)
		},

		async delete(keys: string | string[]) {
			if (typeof keys === 'string') await namespace.delete(keys)
			else await Promise.all(keys.map(key => namespace.delete(key)))
		},
	}
}

/** Preserve existing R2 bindings and adapt only the two KV-backed asset bindings. */
type AssetBindings = { CDN_ASSETS?: R2Bucket; IMAGES?: R2Bucket }

export function withKvAssetBindings<T extends object>(env: T): T {
	const source = env as T & AssetBindings
	const overrides: AssetBindings = {}
	for (const name of ['CDN_ASSETS', 'IMAGES'] as const) {
		const candidate = source[name]
		if (candidate && 'getWithMetadata' in candidate) {
			// RecFlare uses the four object operations above. R2-only multipart uploads
			// remain unavailable when the deployment has no R2 signing configuration.
			overrides[name] = kvAssetBucket(candidate as unknown as KVNamespace) as unknown as R2Bucket
		}
	}
	return Object.keys(overrides).length ? Object.assign(Object.create(env), overrides) : env
}

export function withKvAssets<T extends HonoApp>() {
	return createMiddleware<T>(async (c, next) => {
		if (c.env) c.env = withKvAssetBindings(c.env)
		await next()
	})
}
