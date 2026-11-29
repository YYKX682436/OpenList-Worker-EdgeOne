import assert from "node:assert/strict"
import { test } from "node:test"
import { getActualPath, UserRole } from "./permission"

const guest = {
  role: UserRole.GUEST,
  permission: 0,
  base_path: "/中国移动云盘/MUCHEN-资源下载中心",
}

test("guest paths stay within the configured base path", () => {
  assert.equal(getActualPath(guest, "/"), guest.base_path)
  assert.equal(getActualPath(guest, "/public/file.apk"), `${guest.base_path}/public/file.apk`)
  assert.equal(getActualPath(guest, "/nested/../file.apk"), `${guest.base_path}/file.apk`)

  for (const escape of [
    "/../../私有文件.apk",
    "/%2e%2e/%2e%2e/私有文件.apk",
    "/%252e%252e/%252e%252e/私有文件.apk",
    "/%25252e%25252e/%25252e%25252e/私有文件.apk",
    "\\..\\..\\私有文件.apk",
    "/..../私有文件.apk",
  ]) {
    assert.equal(getActualPath(guest, escape), `${guest.base_path}/私有文件.apk`, escape)
  }
})

test("admin root paths retain their existing mapping", () => {
  const admin = { role: UserRole.ADMIN, permission: 0, base_path: "/" }
  assert.equal(getActualPath(admin, "/中国移动云盘/a.apk"), "/中国移动云盘/a.apk")
})
