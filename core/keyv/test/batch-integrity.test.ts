import { describe, expect, test, vi } from "vitest";
import { keyvStorageCapability } from "../src/capabilities.js";
import { Keyv } from "../src/index.js";
import type { KeyvStorageAdapter, KeyvStorageEntry } from "../src/types/adapters.js";

type Stored = { value: unknown; expires?: number };

/**
 * A v6 adapter whose batch read returns only the rows it finds, with no `undefined` slots. It
 * models the backend that hides the position of a missing key. Its batch delete stays truthful by
 * returning one flag per key.
 */
function createCompressedStore() {
	const map = new Map<string, Stored>();
	const deleted: string[] = [];
	const store = {
		async get(key: string) {
			return map.get(key)?.value;
		},
		async set(key: string, value: unknown) {
			map.set(key, { value });
			return true;
		},
		async delete(key: string) {
			deleted.push(key);
			return map.delete(key);
		},
		async clear() {
			map.clear();
		},
		async has() {
			return false;
		},
		async hasMany(keys: string[]) {
			return keys.map((key) => map.has(key));
		},
		async getMany(keys: string[]) {
			return keys.filter((key) => map.has(key)).map((key) => map.get(key)?.value);
		},
		async setMany(entries: KeyvStorageEntry[]) {
			return entries.map((entry) => {
				map.set(entry.key, { value: entry.value, expires: entry.expires });
				return true;
			});
		},
		async deleteMany(keys: string[]) {
			return keys.map((key) => {
				deleted.push(key);
				return map.delete(key);
			});
		},
		get capabilities() {
			return keyvStorageCapability(store);
		},
		on() {
			return store;
		},
		_map: map,
		_deleted: deleted,
	};

	return store;
}

describe("batch read with a reply-compressing backend", () => {
	test("keeps every fresh key and removes only the expired one", async () => {
		const store = createCompressedStore();
		const keyv = new Keyv({ store: store as unknown as KeyvStorageAdapter });
		const now = Date.now();

		await keyv.set("fresh", "price");
		await keyv.set("stale", "old");
		store._map.set("stale", { value: JSON.stringify({ value: "old", expires: now - 1000 }) });

		const values = await keyv.getMany(["fresh", "missing", "stale"]);

		expect(values).toEqual(["price", undefined, undefined]);
		expect(store._map.has("fresh")).toBe(true);
		expect(store._map.has("stale")).toBe(false);
		expect(store._deleted).toEqual(["stale"]);
	});

	test("keeps a second read aligned after the expired key was pruned", async () => {
		const store = createCompressedStore();
		const keyv = new Keyv({ store: store as unknown as KeyvStorageAdapter });

		await keyv.set("a", 1);
		await keyv.set("b", 2);
		await keyv.set("c", 3);

		expect(await keyv.getMany(["a", "absent", "b", "c"])).toEqual([1, undefined, 2, 3]);
		expect(await keyv.getMany(["a", "absent", "b", "c"])).toEqual([1, undefined, 2, 3]);
	});
});

describe("delete counts", () => {
	test("counts only keys a caller delete really removed", async () => {
		const store = createCompressedStore();
		const keyv = new Keyv({ store: store as unknown as KeyvStorageAdapter, stats: true });

		await keyv.set("a", 1);
		await keyv.set("b", 2);

		const result = await keyv.deleteMany(["a", "b", "missing"]);

		expect(result).toEqual([true, true, false]);
		expect(keyv.stats.deletes).toBe(2);
		expect(keyv.stats.expireDeletes).toBe(0);
	});

	test("counts a read-path expiry cleanup separately from a caller delete", async () => {
		const store = createCompressedStore();
		const keyv = new Keyv({ store: store as unknown as KeyvStorageAdapter, stats: true });
		const now = Date.now();

		await keyv.set("fresh", "price");
		await keyv.set("stale", "old");
		store._map.set("stale", { value: JSON.stringify({ value: "old", expires: now - 1000 }) });

		await keyv.getMany(["fresh", "missing", "stale"]);
		await keyv.delete("fresh");

		expect(keyv.stats.deletes).toBe(1);
		expect(keyv.stats.expireDeletes).toBe(1);
	});

	test("does not count a failed single delete", async () => {
		const store = createCompressedStore();
		const keyv = new Keyv({ store: store as unknown as KeyvStorageAdapter, stats: true });

		expect(await keyv.delete("never-there")).toBe(false);
		expect(keyv.stats.deletes).toBe(0);
	});
});

describe("set receipts", () => {
	test("marks a write false when the store reports it failed", async () => {
		const store = createCompressedStore();
		store.setMany = vi.fn(async (entries: KeyvStorageEntry[]) =>
			entries.map((entry) => entry.key !== "bad"),
		);
		const keyv = new Keyv({ store: store as unknown as KeyvStorageAdapter, stats: true });

		const receipts = await keyv.setMany([
			{ key: "ok", value: 1 },
			{ key: "bad", value: 2 },
		]);

		expect(receipts).toEqual([true, false]);
		expect(keyv.stats.sets).toBe(1);
	});
});
