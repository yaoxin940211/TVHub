import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// The same checks run from extracted source packages, where git metadata is absent.
test('开发指引中的相对链接、常用命令和推荐用例存在', () => {
  const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts
  const guides = [
    'AGENTS.md',
    'README.md',
    ...['docs', '.agents'].flatMap((dir) =>
      readdirSync(dir)
        .filter((file) => file.endsWith('.md'))
        .map((file) => join(dir, file)),
    ),
  ]
  for (const file of guides) {
    const body = readFileSync(file, 'utf8')
    for (const [, target] of body.matchAll(/\]\(([^\s)#]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue
      assert(existsSync(resolve(dirname(file), decodeURIComponent(target))), file + ' 链接无效 ' + target)
    }
    for (const [, name] of body.matchAll(/\bnpm run ([\w:-]+)/g))
      assert(Object.hasOwn(scripts, name), file + ' 未定义的 npm 命令 ' + name)
    if (file === 'AGENTS.md') {
      for (const [, testFile] of body.matchAll(/`([\w/-]+\.(?:test|spec)\.(?:ts|mjs))`/g))
        assert(existsSync(join('test', testFile)), '测试已更名 ' + testFile)
    }
  }
})
