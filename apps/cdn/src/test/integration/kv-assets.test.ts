import { describe, expect, it } from 'vitest'

import { withKvAssetBindings } from '@repo/hono-helpers'

function createBucket() {
	const objects = new Map<string, { bytes: ArrayBuffer; metadata: unknown }>()
	const namespace = {
		async put(key: string, bytes: ArrayBuffer, options: { metadata: unknown }) {
			objects.set(key, { bytes: bytes.slice(0), metadata: options.metadata })
		},
		async getWithMetadata(key: string, type: string) {
			const item = objects.get(key)
			if (!item) return { value: null, metadata: null }
			return {
				value: type === 'stream' ? new Response(item.bytes).body : item.bytes.slice(0),
				metadata: item.metadata,
			}
		},
		async delete(key: string) {
			objects.delete(key)
		},
	}
	return withKvAssetBindings({ CDN_ASSETS: namespace as unknown as R2Bucket }).CDN_ASSETS
}

describe('KV-backed assets', () => {
	it('preserves the MIME type and checksum on a HEAD, then deletes the object', async () => {
		const bucket = createBucket()
		const bytes = new TextEncoder().encode('abcdef')
		const checksum = await crypto.subtle.digest('SHA-256', bytes)
		await bucket.put('room/test', bytes, { sha256: checksum, httpMetadata: { contentType: 'application/octet-stream' } })
		const head = await bucket.head('room/test')
		expect(head?.size).toBe(6)
		expect(head?.checksums.sha256).toEqual(checksum)
		const headers = new Headers()
		head?.writeHttpMetadata(headers)
		expect(headers.get('content-type')).toBe('application/octet-stream')
		await bucket.delete(['room/test'])
		expect(await bucket.get('room/test')).toBeNull()
	})

	it('returns the requested bytes and an empty body when the ETag matches', async () => {
		const bucket = createBucket()
		const created = await bucket.put('room/test', 'abcdef')
		for (const [range, offset, length, expected] of [
			['bytes=1-3', 1, 3, 'bcd'],
			['bytes=-2', 4, 2, 'ef'],
			['bytes=4-', 4, 2, 'ef'],
		] as const) {
			const result = await bucket.get('room/test', { range: new Headers({ range }) })
			expect(result?.range).toEqual({ offset, length })
			expect(result && 'body' in result && await result.text()).toBe(expected)
		}
		const cached = await bucket.get('room/test', { onlyIf: { etagDoesNotMatch: created!.etag } })
		expect(cached?.httpEtag).toBe(created?.httpEtag)
		expect(cached).not.toHaveProperty('body')
	})

	it('rejects an incorrect checksum before writing anything', async () => {
		const bucket = createBucket()
		await expect(bucket.put('room/test', 'abc', { sha256: '0'.repeat(64) })).rejects.toThrow('SHA-256')
		expect(await bucket.head('room/test')).toBeNull()
	})
})
