import assert from "node:assert/strict"
import test from "node:test"
import {
  getDb,
  __resetDbCacheForTest,
  __setStoreBackendLoaderForTest,
} from "../../internal/model/db"
import {
  authorizationInfo,
  maintain139Authorization,
  maintain139Storages,
  refresh139Authorization,
  RENEW_WINDOW,
} from "./renewal"

const DAY = 86_400_000
const now = Date.now()
const auth = (expires: number, account = "13800000000") =>
  btoa(`pc:${account}:old|1|RCS|${expires}|fixture`)
const refreshed = (expires = now + 30 * DAY) =>
  `<root><return>0</return><token>new|1|RCS|${expires}|fixture</token></root>`
const realFetch = globalThis.fetch

async function fixture(authorization = auth(now + DAY)) {
  __resetDbCacheForTest()
  let stored: any = {
    settings: [],
    users: [],
    metas: [],
    shares: [],
    plugins: [],
    storages: [
      {
        id: 1,
        driver: "139Yun",
        mount_path: "/云盘",
        modified: "before",
        addition: JSON.stringify({
          authorization,
          type: "personal_new",
          root_folder_id: "/",
          keep: "unchanged",
        }),
      },
    ],
  }
  let writes = 0
  let failSave = false
  __setStoreBackendLoaderForTest(async () => ({
    name: "fixture",
    isConfigured: async () => true,
    load: async () => structuredClone(stored),
    save: async (db: any) => {
      if (failSave) throw new Error("fixture write failed")
      writes++
      stored = structuredClone(db)
      return true
    },
  }))
  const env = { DB_CIPHER: "none" }
  const db = await getDb(env)
  return {
    env,
    db,
    storage: db.storages[0],
    stored: () => stored,
    writes: () => writes,
    fail: () => {
      failSave = true
    },
  }
}

test("139 automatic renewal safety and persistence", async (t) => {
  t.after(() => {
    globalThis.fetch = realFetch
    __resetDbCacheForTest()
  })
  await t.test("not due: no upstream request or database write", async () => {
    const f = await fixture(auth(now + RENEW_WINDOW + 1))
    globalThis.fetch = async () => {
      throw new Error("must not fetch")
    }
    assert.equal(
      await maintain139Authorization(f.storage, f.env, now),
      "skipped",
    )
    assert.equal(f.writes(), 0)
  })
  await t.test(
    "due boundary: one concurrent refresh, durable token, cache key changed",
    async () => {
      const f = await fixture(auth(now + RENEW_WINDOW))
      let requests = 0
      globalThis.fetch = async (url, init) => {
        requests++
        assert.equal(
          String(url),
          "https://aas.caiyun.feixin.10086.cn/tellin/authTokenRefresh.do",
        )
        assert.equal(init?.redirect, "error")
        assert.match(String(init?.body), /<clienttype>656<\/clienttype>/)
        await new Promise((resolve) => setTimeout(resolve, 5))
        return new Response(refreshed())
      }
      assert.deepEqual(
        await Promise.all([
          maintain139Authorization(f.storage, f.env, now),
          maintain139Authorization(f.storage, f.env, now),
        ]),
        ["renewed", "renewed"],
      )
      assert.equal(requests, 1)
      const saved = JSON.parse(f.stored().storages[0].addition)
      assert.equal(
        authorizationInfo(saved.authorization)?.expires,
        now + 30 * DAY,
      )
      assert.equal(saved.keep, "unchanged")
      assert.notEqual(f.storage.modified, "before")
      assert.equal(f.writes(), 1)
    },
  )
  await t.test(
    "upstream failure retains working token and limits retries",
    async () => {
      const f = await fixture()
      const old = JSON.parse(f.storage.addition).authorization
      let requests = 0
      globalThis.fetch = async () => {
        requests++
        return new Response("<html>upstream failure</html>")
      }
      assert.equal(
        await maintain139Authorization(f.storage, f.env, now),
        "failed",
      )
      assert.equal(
        await maintain139Authorization(f.storage, f.env, now + 1000),
        "failed",
      )
      assert.equal(requests, 1)
      assert.equal(
        JSON.parse(f.stored().storages[0].addition).authorization,
        old,
      )
      assert.equal(f.writes(), 1)
    },
  )
  await t.test(
    "administrator replacement during renewal is never overwritten",
    async () => {
      const f = await fixture()
      const manual = auth(now + 40 * DAY)
      globalThis.fetch = async () => {
        f.storage.addition = JSON.stringify({ authorization: manual })
        return new Response(refreshed())
      }
      assert.equal(
        await maintain139Authorization(f.storage, f.env, now),
        "superseded",
      )
      assert.equal(JSON.parse(f.storage.addition).authorization, manual)
      assert.equal(f.writes(), 0)
    },
  )
  await t.test(
    "failed persistence cannot claim success or leave mutated cache",
    async () => {
      const f = await fixture()
      const before = f.storage.addition
      f.fail()
      globalThis.fetch = async () => new Response(refreshed())
      await assert.rejects(
        maintain139Authorization(f.storage, f.env, now),
        /persist config/,
      )
      assert.equal(f.storage.addition, before)
      assert.equal(f.storage.modified, "before")
    },
  )
  await t.test(
    "expired token reports failure; disabled and share storages skipped",
    async () => {
      const f = await fixture(auth(now - 1))
      globalThis.fetch = async () => {
        throw new Error("must not fetch")
      }
      assert.equal(
        await maintain139Authorization(f.storage, f.env, now),
        "failed",
      )
      f.storage.disabled = true
      assert.equal(
        await maintain139Authorization(f.storage, f.env, now),
        "skipped",
      )
      f.storage.disabled = false
      f.storage.addition = '{"type":"share"}'
      assert.equal(
        await maintain139Authorization(f.storage, f.env, now),
        "skipped",
      )
      assert.equal(f.writes(), 0)
    },
  )
  await t.test(
    "invalid or non-extending upstream responses cannot replace authorization",
    async () => {
      for (const body of [
        "<!DOCTYPE root><root/>",
        "<root><return>0</return></root>",
        refreshed(now),
        "<root><return>401</return><token>secret</token></root>",
      ]) {
        globalThis.fetch = async () => new Response(body)
        await assert.rejects(refresh139Authorization(auth(now + DAY)))
      }
    },
  )
  await t.test(
    "maintenance reports counts without disclosing storage or credentials",
    async () => {
      const f = await fixture()
      globalThis.fetch = async () => new Response(refreshed())
      assert.deepEqual(await maintain139Storages(f.env), {
        renewed: 1,
        failed: 0,
        skipped: 0,
        superseded: 0,
      })
      assert.deepEqual(await maintain139Storages(f.env), {
        renewed: 0,
        failed: 0,
        skipped: 1,
        superseded: 0,
      })
    },
  )
})

test("scheduled route does not allow forced refresh or expose credentials", async (t) => {
  t.after(() => {
    globalThis.fetch = realFetch
    __resetDbCacheForTest()
  })
  const { publicRouter } = await import("../../server/public")
  const f = await fixture(auth(now + 30 * DAY))
  globalThis.fetch = async () => {
    throw new Error("must not fetch")
  }
  const response = await publicRouter.request(
    "http://localhost/139-maintenance?force=true",
    {},
    f.env,
  )
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.deepEqual(await response.json(), {
    code: 200,
    data: { renewed: 0, failed: 0, skipped: 1, superseded: 0 },
  })
  assert.equal(f.writes(), 0)
  f.storage.addition = JSON.stringify({ authorization: auth(now - 1) })
  const failed = await publicRouter.request(
    "http://localhost/139-maintenance",
    {},
    f.env,
  )
  assert.equal(failed.status, 503)
  assert.deepEqual(await failed.json(), {
    code: 503,
    data: { renewed: 0, failed: 1, skipped: 0, superseded: 0 },
  })
})
