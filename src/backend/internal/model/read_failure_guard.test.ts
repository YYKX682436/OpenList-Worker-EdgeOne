import assert from "node:assert/strict"
import { test } from "node:test"
import { blobDriver } from "./store/driver/blob"
import {
  __resetDbCacheForTest,
  __setStoreBackendLoaderForTest,
  getDb,
  getDbLoadError,
  saveDb,
} from "./db"
import { getOrInitUsers } from "../../server/auth"
import { getSignPolicy } from "../../pkg/sign"

test("Blob read errors are not mistaken for a missing configuration", async () => {
  const env = {
    ESA_BLOB: {
      get: async () => { throw new Error("storage unavailable") },
      put: async () => {},
    },
  }
  await assert.rejects(blobDriver.get("openlist_config", env), /storage unavailable/)
})

test("failed config read prevents forced writes and fails closed for downloads", async () => {
  __resetDbCacheForTest()
  let writes = 0
  __setStoreBackendLoaderForTest(async () => ({
    name: "unavailable",
    isConfigured: async () => true,
    load: async () => { throw new Error("storage unavailable") },
    save: async () => { writes++; return true },
  }))
  const env = { ADMIN_PASS: "test-password" }
  const fallback = await getDb(env)
  assert.match(getDbLoadError() || "", /storage unavailable/)
  assert.equal(await saveDb(fallback, env, { force: true }), false)
  await assert.rejects(getOrInitUsers(env), /configuration is unreadable/)
  assert.equal((await getSignPolicy({ env })).enabled, true)
  assert.equal(writes, 0)
  __resetDbCacheForTest()
})
