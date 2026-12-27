import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { expect, test as base } from '@playwright/test'
import { join } from 'node:path'
import { startPreview } from '../helpers/server'

type Preview = Awaited<ReturnType<typeof startPreview>>
const test = base.extend<object, { preview: Preview }>({
  preview: [
    async ({ browser }, use) => {
      expect(browser.isConnected()).toBe(true)
      const preview = await startPreview()
      try {
        await use(preview)
      } finally {
        await preview.close()
      }
    },
    { scope: 'worker' },
  ],
  baseURL: async ({ preview }, use) => use(preview.url),
  page: async ({ page, preview }, use) => {
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !m.text().includes('401 (Unauthorized)')) errors.push(m.text())
    })
    await page.route('**/*', (route) => {
      const request = route.request()
      if (new URL(request.url()).origin === preview.url) return route.continue()
      errors.push('外部请求 ' + request.url())
      return route.abort()
    })
    await use(page)
    expect(errors).toEqual([])
  },
})

test('开发服务器隔离账号和下载文件，未知接口返回 JSON', async ({ request }) => {
  for (const path of ['/data/initial-admin.txt', '/downloads/.queue.db', '/.git/config']) {
    expect((await request.get(path)).status()).toBe(404)
  }
  const missing = await request.get('/api/no-such-endpoint')
  expect(missing.status()).toBe(404)
  expect(missing.headers()['content-type']).toContain('application/json')
})

test('点播同步时显示空搜索结果，自动刷新后显示新入库的影片', async ({ page }) => {
  await page.clock.install()
  let queries = 0
  await page.route('**/api/vod?*', async (route) => {
    const response = await route.fetch()
    const data = await response.json()
    if (++queries === 1) Object.assign(data, { items: [], total: 0, pages: 0, syncing: true })
    await route.fulfill({ response, json: data })
  })
  await page.goto('/vod?q=星海')
  const message = page.locator('.library .empty')
  await expect(message).toContainText('本地暂无匹配影片')
  await expect(message).toContainText('自动刷新')
  await page.clock.fastForward(6100)
  await expect(page.locator('.poster')).toContainText('星海列车')
  await expect(message).toHaveCount(0)
})

test('片库请求长时间没有响应时可重试原搜索', async ({ page }) => {
  await page.clock.install()
  await page.route('**/api/vod?*', () => {}, { times: 1 })
  const pending = page.waitForRequest('**/api/vod?*')
  await page.goto('/vod?q=星海')
  await pending
  await expect(page.locator('.library .empty')).toContainText('正在加载片库')
  await page.clock.fastForward(21000)
  await expect(page.locator('.library .alert')).toContainText('片库请求超时')
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.locator('.poster')).toContainText('星海列车')
})

for (const [width, height] of [
  [390, 844],
  [820, 1180],
  [1440, 900],
]) {
  test('搜索、筛选和页面宽度 ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height })
    await page.goto('/')
    await expect(page.locator('.poster')).toHaveCount(4)
    const input = page.getByLabel('搜索片名、演员或导演')
    await input.fill('星海')
    await input.press('Enter')
    await expect(page.locator('.poster')).toHaveCount(1)
    await expect(page.locator('.poster')).toContainText('星海列车')
    await page.getByLabel('年份').selectOption({ label: '2024' })
    await expect(page.locator('.poster')).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1)
  })
}

test('游客可在手机上取消或确认删除单部观看记录，刷新后保留收藏和其他影片', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  const posters = page.locator('.poster')
  await expect(posters).toHaveCount(4)
  await expect(page.getByTitle('删除观看记录')).toHaveCount(0)
  await page.evaluate(() => {
    const id = (name: string) =>
      new URL(
        document.querySelector<HTMLAnchorElement>('.poster a[title="' + name + '"]')!.href,
      ).searchParams.get('film')!
    const entry = { time: 10, duration: 30, at: Date.now(), label: '第1集', episode: 'n1', route: '1' }
    localStorage.setItem(
      'tvhub.vod.history',
      JSON.stringify({ [id('山谷日记')]: entry, [id('星海列车')]: entry }),
    )
    localStorage.setItem('tvhub.vod.favorites', JSON.stringify([id('山谷日记')]))
  })
  await page.getByRole('button', { name: '最近观看' }).click()
  await expect(posters).toHaveCount(2)
  const remove = page.getByRole('button', { name: '删除《山谷日记》的观看记录' })
  page.once('dialog', (d) => d.dismiss())
  await remove.click()
  await expect(posters).toHaveCount(2)
  page.once('dialog', (d) => d.accept())
  await remove.click()
  await expect(posters).toHaveCount(1)
  await expect(page.locator('.heading small')).toHaveText('1')
  await page.reload()
  await expect(posters).toHaveCount(1)
  await expect(posters).toContainText('星海列车')
  await page.getByRole('button', { name: '我的收藏' }).click()
  await expect(posters).toContainText('山谷日记')
  await expect(posters).not.toContainText('看到')
  await expect(page.getByTitle('删除观看记录')).toHaveCount(0)
})

test('关闭已暂停的游客播放页不会恢复在另一页删除的观看记录', async ({ page }) => {
  await page.goto('/')
  const href = await page.locator('.poster a[title="山谷日记"]').getAttribute('href')
  await page.goto(href!)
  const video = page.locator('.player video')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0)
  await video.evaluate((v: HTMLVideoElement) => v.pause())
  const history = await page.context().newPage()
  await history.goto('/vod?view=2')
  history.once('dialog', (d) => d.accept())
  await history.getByTitle('删除观看记录').click()
  await expect(history.locator('.library .empty')).toBeVisible()
  await page.goto('/vod?view=2')
  await expect(page.locator('.library .empty')).toBeVisible()
})

test('账号失效时保留观看记录，重新登录后可删除且不修改游客进度', async ({ page, preview }) => {
  const password = readFileSync(join(preview.work, 'data/initial-viewer.txt'), 'utf8')
    .split('\n')[1]
    .split(' ')[1]
  const headers = { 'X-TVHub': '1' }
  const login = async () => {
    const result = await page.request.post('/api/viewer/login', {
      headers,
      data: { username: 'home', password },
    })
    expect(result.ok()).toBe(true)
  }
  await login()
  const { user } = await (await page.request.get('/api/viewer/history')).json()
  const { items } = await (await page.request.get('/api/vod')).json()
  const film = items[0].film
  const data = { viewer: user.id, film, episode: 'n1', time: 10, duration: 30 }
  expect((await page.request.post('/api/viewer/progress', { headers, data })).ok()).toBe(true)
  await page.goto('/vod?view=2')
  const remove = page.getByTitle('删除观看记录')
  await expect(remove).toBeVisible()
  await page.evaluate(
    (id) => localStorage.setItem('tvhub.vod.history', JSON.stringify({ [id]: { time: 4 } })),
    film,
  )
  await page.request.post('/api/viewer/logout', { headers })
  page.on('dialog', (d) => d.accept())
  await remove.click()
  await expect(page.getByRole('alert')).toContainText('观看账号')
  await expect(remove).toBeVisible()
  await login()
  await page.reload()
  await remove.click()
  await expect(page.locator('.library .empty')).toBeVisible()
  await page.reload()
  await expect(page.locator('.heading small')).toHaveText('0')
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('tvhub.vod.history')!))).toEqual({
    [film]: { time: 4 },
  })
})

test('电脑播放页保留操作说明和本机下载，隐藏手机下载入口', async ({ page }) => {
  await page.goto('/')
  const href = await page.locator('.poster a[title="山谷日记"]').getAttribute('href')
  await page.goto(href!)
  await expect(page.getByRole('button', { name: '下载视频' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^(下载到手机|手机下载中心)$/ })).toHaveCount(0)
  await page.getByRole('button', { name: '操作说明' }).click()
  await expect(page.getByRole('dialog', { name: '操作说明' })).toBeVisible()
})

test('播放页可以切换线路和分集', async ({ page }) => {
  await page.goto('/')
  const href = await page.locator('.poster a[title="山谷日记"]').getAttribute('href')
  await page.goto(href!)
  const video = page.locator('video').first()
  await expect(video).toBeVisible()
  await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState)).toBeGreaterThan(0)
  const other = page.locator('.providers button:not(.chosen)').first()
  const provider = await other.locator('strong').innerText()
  await other.click()
  await expect(page.locator('.providers .chosen')).toContainText(provider)
  await page.locator('.episodes button').filter({ hasText: '第2集' }).first().click()
  await expect(page.locator('.episodes .chosen')).toContainText('第2集')
})

test('按剧标记片头片尾，刷新优先续播，选集跳片头后可以从头看', async ({ page }) => {
  await page.goto('/')
  const href = await page.locator('.poster a[title="山谷日记"]').getAttribute('href')
  await page.goto(href!)
  const video = page.locator('.player video')
  const settings = page.getByRole('button', { name: '播放设置', exact: true })
  const dialog = page.getByRole('dialog', { name: '播放设置' })
  const save = dialog.getByRole('button', { name: '保存并应用到本剧' })
  const time = () => video.evaluate((v: HTMLVideoElement) => v.currentTime)
  async function pauseAt(seconds: number) {
    await video.evaluate((v: HTMLVideoElement, t) => {
      v.pause()
      v.currentTime = t
    }, seconds)
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.seeking)).toBe(false)
  }
  await expect.poll(time).toBeGreaterThan(0)
  await pauseAt(8)
  await settings.click()
  await expect(dialog.getByLabel('跳过片头')).not.toBeChecked()
  await expect(dialog.getByLabel('跳过片尾')).not.toBeChecked()
  await dialog.getByText('将当前位置设为片头结束').click()
  await expect(dialog.getByLabel('片头秒数')).toHaveValue('8')
  await dialog.getByLabel('跳过片尾').check()
  await dialog.getByLabel('片尾秒数').fill('28')
  await save.click()
  await expect(dialog.getByRole('alert')).toContainText('短于本集时长')
  await dialog.getByLabel('跳过片尾').uncheck()
  await save.click()
  await expect(dialog).toBeHidden()
  await expect(video).toHaveJSProperty('paused', true)
  await pauseAt(30)
  await settings.click()
  await dialog.getByText('将当前位置设为片尾开始').click()
  await expect(dialog.getByLabel('片尾秒数')).toHaveValue('6')
  await save.click()
  await pauseAt(3)
  await page.reload()
  await expect(page.locator('.resume')).toContainText('已续播至 00:03')
  await expect.poll(time).toBeGreaterThanOrEqual(3)
  expect(await time()).toBeLessThan(8)
  await page.locator('.info button').click()
  await expect(page.locator('.skip-prompt')).toContainText('已跳过片头 00:08')
  await expect.poll(time).toBeGreaterThanOrEqual(8)
  await page.getByRole('button', { name: '从头看', exact: true }).click()
  await expect.poll(time).toBeLessThan(3)
  await expect(page.locator('.skip-prompt')).toBeHidden()
  await settings.click()
  await expect(video).toHaveJSProperty('paused', true)
  await expect(dialog.getByLabel('片尾秒数')).toHaveValue('6')
  await dialog.getByLabel('片尾秒数').fill('10')
  await page.keyboard.press('Escape')
  await expect(video).toHaveJSProperty('paused', false)
  await settings.click()
  await expect(dialog.getByLabel('片尾秒数')).toHaveValue('6')
})

test('跳过片尾自动连播并跳片头，可取消本集倒计时，最后一集保留片尾', async ({ page }) => {
  await page.goto('/')
  const href = await page.locator('.poster a[title="山谷日记"]').getAttribute('href')
  await page.goto(href!)
  const video = page.locator('.player video')
  const prompt = page.locator('.skip-prompt')
  const current = page.locator('.episodes .chosen')
  const time = () => video.evaluate((v: HTMLVideoElement) => v.currentTime)
  await expect.poll(time).toBeGreaterThan(0)
  await page.getByRole('button', { name: '播放设置', exact: true }).click()
  await page.getByLabel('跳过片头').check()
  await page.getByLabel('片头秒数').fill('6')
  await page.getByLabel('跳过片尾').check()
  await page.getByLabel('片尾秒数').fill('8')
  await page.getByRole('button', { name: '保存并应用到本剧' }).click()
  await expect(video).toHaveJSProperty('paused', false)
  await video.evaluate((v: HTMLVideoElement) => (v.currentTime = 26))
  await expect(prompt).toContainText('秒后播放下一集')
  await expect(current).toHaveText('第2集')
  await expect(prompt).toContainText('已跳过片头 00:06')
  await video.evaluate((v: HTMLVideoElement) => (v.currentTime = 25))
  await page.getByRole('button', { name: '继续看本集' }).click()
  await expect.poll(time).toBeGreaterThan(28)
  await expect(current).toHaveText('第2集')
  await expect(prompt).toBeHidden()
  await page.locator('.episodes button').last().click()
  await expect(prompt).toContainText('已跳过片头')
  await video.evaluate((v: HTMLVideoElement) => (v.currentTime = 26))
  await expect.poll(time).toBeGreaterThan(27)
  await expect(prompt).toBeHidden()
  await expect.poll(time).toBeGreaterThan(28)
  await expect(page.locator('.episodes button').last()).toHaveClass(/chosen/)
})

test.describe('手机全屏', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

  test('横屏设置 HLS 片头，重新打开自动跳过且不影响其他剧集', async ({ page }) => {
    const hlsSupported = await page.evaluate(
      () =>
        !!(
          window.MediaSource || document.createElement('video').canPlayType('application/vnd.apple.mpegurl')
        ),
    )
    test.skip(!hlsSupported, '此浏览器没有原生 HLS 或 MediaSource')
    await page.goto('/')
    const hls = await page.locator('.poster a[title="远山与河流"]').getAttribute('href')
    const other = await page.locator('.poster a[title="山谷日记"]').getAttribute('href')
    await page.goto(hls!)
    const player = page.locator('.player')
    const video = player.locator('video')
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0)
    await player.press('w')
    await expect(player).toHaveClass(/rotated/)
    await player.getByRole('button', { name: '播放设置' }).tap()
    const dialog = page.getByRole('dialog', { name: '播放设置' })
    await expect(dialog).toBeVisible()
    const bounds = await dialog.boundingBox()
    expect(bounds!.height).toBeGreaterThan(bounds!.width)
    expect(await dialog.evaluate((d) => d.scrollHeight <= d.clientHeight)).toBe(true)
    await dialog.getByLabel('跳过片头').check()
    await dialog.getByLabel('片头秒数').fill('9')
    await dialog.getByRole('button', { name: '保存并应用到本剧' }).tap()
    await expect(video).toHaveJSProperty('paused', false)
    await page.goto(other!)
    await page.getByRole('button', { name: '播放设置', exact: true }).tap()
    await expect(dialog.getByLabel('跳过片头')).not.toBeChecked()
    await page.evaluate(() => localStorage.removeItem('tvhub.vod.history'))
    await page.goto(hls!)
    await expect(player.locator('.skip-prompt')).toContainText('已跳过片头 00:09')
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThanOrEqual(9)
    await player.getByRole('button', { name: '从头看' }).tap()
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(3)
  })

  test('手机点播和横屏直播隐藏操作说明，保留下载和列表', async ({ page }) => {
    await page.route('**/api/status', (r) => r.fulfill({ json: { api: 2, service: 'TVHub', local: false } }))
    await page.goto('/')
    const href = await page.locator('.poster a[title="山谷日记"]').getAttribute('href')
    await page.goto(href!)
    const help = page.getByRole('button', { name: '操作说明' })
    await expect(page.getByRole('button', { name: '下载到手机' })).toBeVisible()
    await expect(page.getByRole('button', { name: '下载视频' })).toHaveCount(0)
    await expect(page.getByRole('link', { name: '下载管理' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '选集', exact: true })).toBeVisible()
    await expect(help).toHaveCount(0)
    await page.setViewportSize({ width: 844, height: 390 })
    await page.goto('/?view=0')
    await expect(page.getByRole('button', { name: '频道列表', exact: true })).toBeVisible()
    await expect(help).toHaveCount(0)
  })

  test('仅支持视频全屏时，点播全屏按钮直接调用当前视频的系统控件', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(document, 'fullscreenEnabled', { value: false })
      Object.defineProperties(HTMLVideoElement.prototype, {
        webkitSupportsFullscreen: { value: true },
        webkitEnterFullscreen: {
          value(this: HTMLVideoElement) {
            this.dataset.fullscreen = String(navigator.userActivation.isActive)
          },
        },
      })
    })
    await page.goto('/')
    const href = await page.locator('.poster a[title="山谷日记"]').getAttribute('href')
    await page.goto(href!)
    const video = page.locator('.player video')
    await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState)).toBeGreaterThan(0)
    await page.getByRole('button', { name: '全屏', exact: true }).tap()
    await expect(video).toHaveAttribute('data-fullscreen', 'true')
    await expect(page.locator('.player')).not.toHaveClass(/expanded|rotated/)
  })
})

test('播放已下载影片时直读成片，不测速或请求原视频，拖动仍可播放', async ({ page }) => {
  const media = new Set<string>()
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/media/') || path === '/api/playback/probe') media.add(path)
  })
  await page.goto('/')
  const href = await page.locator('.poster a[title="暮色飞船"]').getAttribute('href')
  await page.goto(href!)
  await expect(page.getByText('正在播放服务电脑上的已下载视频')).toBeVisible()
  const video = page.locator('.player video')
  await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState)).toBeGreaterThan(0)
  await video.evaluate((v) => ((v as HTMLVideoElement).currentTime = 20))
  await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState)).toBeGreaterThan(1)
  // WebKit 的原生媒体请求可能不经过 Playwright，直接核对实际解码的地址。
  media.add(await video.evaluate((v) => new URL((v as HTMLVideoElement).currentSrc).pathname))
  expect([...media]).toHaveLength(1)
  expect([...media][0]).toMatch(/^\/media\/v\d+-\d+-\d+\.[a-f0-9]{24}\.mp4$/)
})

test('点播清单与首片连续慢响应时不提前换源，首片只请求一次', async ({ page }) => {
  await page.goto('/')
  const href = await page.locator('.poster a[title="远山与河流"]').getAttribute('href')
  await page.route(/\/api\/vod\/[a-f0-9]+$/, async (route) => {
    const response = await route.fetch()
    const data = await response.json()
    const main = data.routes[0]
    data.routes.push({
      ...main,
      name: '模拟备用',
      id: 'backup',
      episodes: [{ ...main.episodes[0], path: '/media/backup.m3u8' }],
    })
    await route.fulfill({ response, json: data })
  })
  await page.route('**/api/playback/probe', (route) => route.fulfill({ json: { ok: true, ms: 100 } }))
  // 分两段等待，总时长超过首播的无进展时限，确保收到清单会重置计时。
  await page.route('**/media/*.m3u8', async (route) => {
    if (route.request().url().endsWith('backup.m3u8')) return route.abort()
    await new Promise((resolve) => setTimeout(resolve, 9000))
    await route.continue()
  })
  let first = ''
  let requests = 0
  await page.route('**/media/*.ts', async (route) => {
    const url = route.request().url()
    first ||= url
    if (url === first && ++requests === 1) await new Promise((resolve) => setTimeout(resolve, 16500))
    await route.continue()
  })
  await page.goto(href!)
  await expect
    .poll(() => page.locator('.player video').evaluate((v) => (v as HTMLVideoElement).currentTime), {
      timeout: 36000,
    })
    .toBeGreaterThan(0)
  await expect(page.locator('.providers .chosen')).toContainText('模拟片库')
  expect(requests).toBe(1)
})

test('点播遇到无法解码的视频立即切换至备用源', async ({ page }) => {
  await page.goto('/')
  const href = await page.locator('.poster a[title="星海列车"]').getAttribute('href')
  let failed = ''
  await page.route(/\/media\/v\d+-\d+-\d+\.mp4$/, (route) => {
    failed ||= route.request().url()
    if (route.request().url() === failed) return route.fulfill({ contentType: 'video/mp4', body: 'invalid' })
    return route.continue()
  })
  await page.goto(href!)
  const video = page.locator('.player video')
  await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).currentTime)).toBeGreaterThan(0)
  expect(failed).toBeTruthy()
  expect(await video.evaluate((v) => (v as HTMLVideoElement).currentSrc)).not.toBe(failed)
})

test('成片无法解码时网页播放器回退原线路', async ({ page }) => {
  let attempted = false
  await page.route(/\/media\/v\d+-\d+-\d+\.[a-f0-9]{24}\.mp4$/, (route) => {
    attempted = true
    return route.fulfill({ contentType: 'video/mp4', body: 'invalid' })
  })
  await page.goto('/')
  const href = await page.locator('.poster a[title="暮色飞船"]').getAttribute('href')
  await page.goto(href!)
  const video = page.locator('.player video')
  await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState)).toBeGreaterThan(0)
  expect(attempted).toBe(true)
  await expect(video).toHaveAttribute('src', /^\/media\/v\d+-\d+-\d+\.mp4$/)
})

test('切换直播频道并查看节目单', async ({ page }) => {
  await page.goto('/?view=0')
  const channel = page.locator('.station').filter({ hasText: '海湾频道' })
  await expect(channel).toContainText('沿海漫步')
  await channel.click()
  await expect(channel).toHaveAttribute('aria-current', 'true')
  await page.getByTitle('下一频道').click()
  await expect(page.locator('.station.selected')).toContainText('山野频道')
})

test('删除直播观看记录不切台，方向键仍能在频道间移动', async ({ page }) => {
  await page.goto('/')
  await page.evaluate(() => localStorage.setItem('recent', JSON.stringify(['海湾频道', '山野频道'])))
  await page.goto('/?view=2')
  const stations = page.locator('.station')
  await expect(stations).toHaveCount(2)
  await expect(page.locator('.meta h1')).toHaveText('海湾频道')
  await stations.first().press('ArrowDown')
  await expect(stations.last()).toBeFocused()
  page.once('dialog', (d) => d.accept())
  await page.getByRole('button', { name: '删除「山野频道」的观看记录' }).click()
  await expect(stations).toHaveCount(1)
  await expect(page.locator('.meta h1')).toHaveText('海湾频道')
  await page.reload()
  await expect(stations).toHaveCount(1)
  await expect(stations).toHaveText(/海湾频道/)
})

test('管理员登录和退出只使用当前临时实例', async ({ page, preview }) => {
  await page.goto('/admin')
  const password = readFileSync(join(preview.work, 'data/initial-admin.txt'), 'utf8')
    .split('\n')[1]
    .split(' ')[1]
  await page.getByLabel('密码', { exact: true }).fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('heading', { name: '媒体管理' })).toBeVisible()
  await page.getByRole('button', { name: '退出', exact: true }).click()
  await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible()
})

test('出口监控仅管理员可读，手机上可以查看实时流量、切换原因和历史记录', async ({ page, preview }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  expect((await page.request.get('/api/admin/egress')).status()).toBe(401)
  expect((await page.request.get('/api/admin/egress/sources')).status()).toBe(401)
  await page.goto('/admin')
  const password = readFileSync(join(preview.work, 'data/initial-admin.txt'), 'utf8')
    .split('\n')[1]
    .split(' ')[1]
  await page.getByLabel('密码', { exact: true }).fill(password)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('登录').click()
  await button('出口监控').click()
  await expect(page.getByRole('heading', { name: '出口监控' })).toBeVisible()
  expect((await page.request.get('/api/admin/egress')).status()).toBe(200)
  const db = new DatabaseSync(join(preview.work, 'data/egress.db'))
  try {
    const now = Date.now(),
      past = now - 2 * 86400000
    const insert = db.prepare('INSERT INTO egress VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    insert.run(
      'current',
      '点播',
      '春日 · 第1集',
      '高清',
      'fallback',
      '切换至备用 · HTTP 403',
      '',
      now,
      now,
      2,
      1048576,
      36123,
    )
    insert.run('past', '点播', '冬夜 · 正片', '高清', 'primary', '首选出口', '', past, past, 1, 1024, 35200)
    await expect(page.getByText('春日 · 第1集')).toBeVisible({ timeout: 7000 })
    await expect(page.getByText('冬夜 · 正片')).toHaveCount(0)
    await expect(page.getByText('切换至备用 · HTTP 403')).toBeVisible()
    await expect(page.getByText('端口 36123')).toBeVisible()
    await expect(page.locator('.entry').getByText('1.0 MB')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    await button('历史记录').click()
    await expect(page.getByText('冬夜 · 正片')).toBeVisible()
    const topology = page.getByRole('region', { name: '网络拓扑图' })
    await expect(topology.getByRole('button', { name: /代理/ })).toContainText('1.0 MB')
    await topology.getByRole('button', { name: /直连/ }).click()
    await expect(page.getByLabel('筛选出口')).toHaveValue('primary')
    await expect(page.getByText('冬夜 · 正片')).toBeVisible()
    await expect(page.getByText('春日 · 第1集')).toHaveCount(0)
    await page.getByLabel('历史时间范围').selectOption('1')
    await expect(page.getByText('没有符合筛选条件的记录')).toBeVisible()
    await page.getByLabel('筛选出口').selectOption('')
    await button('仅看切换').click()
    await page.getByLabel('搜索片名或线路').fill('春日')
    await expect(page.getByText('春日 · 第1集')).toBeVisible()
    const evidence = db.prepare('INSERT INTO route_evidence VALUES(?,?,?,?,?,?,?,?,?,?)')
    evidence.run('cdn.test', '春日 · 第1集', '高清', 0, now, now, 0, 0, now, now)
    evidence.run('stream.test', '冬夜 · 正片', '全站', now, now, 0, 0, 0, 0, now)
    evidence.run('live.test', 'CCTV-3', '直播', now, 0, 0, 0, 0, 0, now)
    evidence.run('movie.test', '夏日', '高清', 0, now, 0, 0, 0, 0, now)
    evidence.run('direct.test', '秋日', '高清', now, 0, 0, now, now, 0, now)
    evidence.run('blocked.test', '受限频道', '直播', 0, 0, now, now, 0, 0, now)
    await button('片源统计').click()
    const panel = page.getByRole('region', { name: '片源统计' })
    await expect(panel.getByText('冬夜 · 正片')).toBeVisible()
    await panel.getByRole('button', { name: /直连可用\s*1/ }).click()
    await expect(panel.getByText('CCTV-3')).toBeVisible()
    await expect(panel.getByText('冬夜 · 正片')).toHaveCount(0)
    await panel.getByRole('button', { name: /代理可用\s*1/ }).click()
    await expect(panel.getByText('夏日')).toBeVisible()
    await expect(panel.getByText('CCTV-3')).toHaveCount(0)
    await panel.getByRole('button', { name: /待确认\s*1/ }).click()
    await expect(panel.getByText('受限频道')).toBeVisible()
    await expect(panel.getByText('夏日')).toHaveCount(0)
    await panel.getByRole('button', { name: /地区限制\s*2/ }).click()
    await expect(panel.getByText('必须直连')).toBeVisible()
    await expect(panel.getByText('必须代理')).toBeVisible()
    await expect(panel.getByText('直连 · 地区限制')).toBeVisible()
    await expect(panel.getByText('冬夜 · 正片')).toHaveCount(0)
    await panel.getByLabel('搜索片名、线路或域名').fill('stream.test')
    await expect(panel.getByText('没有符合筛选条件的片源')).toBeVisible()
    await panel.getByRole('button', { name: /双出口可用/ }).click()
    await expect(panel.getByText('冬夜 · 正片')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    await button('历史记录').click()
    await expect(page.getByLabel('搜索片名或线路')).toHaveValue('春日')
  } finally {
    db.prepare("DELETE FROM route_evidence WHERE host IN ('cdn.test','stream.test','live.test','movie.test','direct.test','blocked.test')").run()
    db.prepare("DELETE FROM egress WHERE id IN ('current','past')").run()
    db.close()
  }
})

test('管理员添加多仓订阅，识别已有点播源并自动同步新直播列表', async ({ page, preview }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const endpoint = '/api/admin/stores'
  const headers = { 'X-TVHub': '1' }
  const data = { action: 'add', address: 'https://media.tvhub.test/stores.json' }
  expect((await page.request.post(endpoint, { headers, data })).status()).toBe(401)
  await page.goto('/admin')
  const password = readFileSync(join(preview.work, 'data/initial-admin.txt'), 'utf8')
    .split('\n')[1]
    .split(' ')[1]
  await page.getByLabel('密码', { exact: true }).fill(password)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('登录').click()
  await button('多仓订阅').click()
  expect((await page.request.post(endpoint, { data })).status()).toBe(403)
  expect(
    (
      await page.request.post(endpoint, { headers: { ...headers, Origin: 'http://external.test' }, data })
    ).status(),
  ).toBe(403)
  await button('添加多仓订阅').click()
  await page.getByLabel('多仓名称').fill('家庭订阅')
  await page.getByLabel('订阅地址').fill(data.address)
  await button('保存').click()
  await expect(page.getByText('上次扫描新增 1 个来源')).toBeVisible()
  await expect(button('点播源 1')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await button('直播源 1').click()
  const row = page.getByRole('row').filter({ hasText: '多仓测试频道' })
  await expect(page.getByRole('row')).toHaveCount(2)
  await expect(button('查看全部直播源')).toBeVisible()
  await expect(row).toContainText('多仓 · 家庭订阅')
  await expect(row.getByRole('cell', { name: '1', exact: true })).toBeVisible()
  await button('多仓订阅').click()
  await button('停用').click()
  await expect(button('立即扫描')).toBeDisabled()
  page.once('dialog', (dialog) => dialog.accept())
  await button('删除多仓订阅 家庭订阅').click()
  await expect(page.getByText(/暂无订阅/)).toBeVisible()
  await button('直播源').click()
  await expect(row).toBeVisible()
  page.once('dialog', (dialog) => dialog.accept())
  await row.getByTitle('删除').click()
  await expect(row).toHaveCount(0)
})

test('手机下载完成并关闭页面后，其他设备直读成片，暂停和拖动仍保持播放', async ({
  page,
  browser,
  preview,
}) => {
  await page.goto('/')
  const href = await page.locator('.poster a[title="星海列车"]').getAttribute('href')
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
  let cancel: () => Promise<number>
  try {
    await phone.goto(new URL(href!, preview.url).href)
    const response = phone.waitForResponse(
      (r) => r.url().endsWith('/api/phone-downloads') && r.request().method() === 'POST',
    )
    await phone.getByRole('button', { name: '下载到手机', exact: true }).tap()
    const added = await response
    const { token } = await added.json()
    const headers = { 'X-TVHub': '1', 'X-TVHub-Phone': added.request().headers()['x-tvhub-phone'] }
    cancel = async () =>
      (await page.request.post('/api/phone-downloads/' + token + '/cancel', { headers })).status()
    await expect(phone.getByRole('link', { name: '保存 MP4' })).toBeVisible({ timeout: 20000 })
  } finally {
    await phone.close()
  }
  const media = new Set<string>()
  const events: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/media/') || path === '/api/playback/probe') media.add(path)
    if (path === '/api/playback/event') events.push(request.postDataJSON().kind)
  })
  await page.goto(href!)
  await expect(page.getByText('正在播放手机下载中心的成片')).toBeVisible()
  await expect.poll(() => events).toContain('playing')
  const video = page.locator('.player video')
  await video.evaluate((v) => {
    const player = v as HTMLVideoElement
    player.pause()
    player.currentTime = 20
  })
  await expect.poll(() => events).toContain('pause')
  await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState)).toBeGreaterThan(1)
  media.add(await video.evaluate((v) => new URL((v as HTMLVideoElement).currentSrc).pathname))
  expect([...media]).toHaveLength(1)
  expect([...media][0]).toMatch(/^\/media\/v\d+-\d+-\d+\.p[a-f0-9]{24}\.mp4$/)
  expect(await cancel()).toBe(409)
  await page.getByText('返回片库', { exact: true }).first().click()
  await expect.poll(cancel).toBe(204)
})

const phoneTest = test.extend({ hasTouch: true, isMobile: true })

phoneTest('管理员切换成人影片，刷新后保持设置并限制已有链接', async ({ page, preview }) => {
  const headers = { 'X-TVHub': '1' }
  const post = (showAdult: unknown, extra: Record<string, string> = headers) =>
    page.request.post('/api/admin/adult', { headers: extra, data: { showAdult } })
  const find = async () =>
    (await (await page.request.get('/api/vod?category=里番&q=分级测试样片')).json()).items
  expect((await post(true)).status()).toBe(401)
  expect(await find()).toHaveLength(0)
  await page.goto('/admin')
  const password = readFileSync(join(preview.work, 'data/initial-admin.txt'), 'utf8')
    .split('\n')[1]
    .split(' ')[1]
  await page.getByLabel('密码', { exact: true }).fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const settings = page.getByRole('button', { name: '片库设置' })
  await settings.click()
  const toggle = page.getByRole('switch', { name: '显示成人影片' })
  await expect(toggle).not.toBeChecked()
  expect((await post(true, {})).status()).toBe(403)
  expect((await post(true, { ...headers, Origin: 'https://example.org' })).status()).toBe(403)
  expect((await post('false')).status()).toBe(400)
  await toggle.click()
  await expect(toggle).toBeChecked()
  await page.reload()
  await settings.click()
  await expect(toggle).toBeChecked()
  await page.setViewportSize({ width: 375, height: 780 })
  await page.goto('/vod')
  const posters = page.locator('.poster')
  const tab = page.getByRole('button', { name: '里番', exact: true })
  await expect(posters).toHaveCount(4)
  await expect(posters.filter({ hasText: '分级测试样片' })).toHaveCount(0)
  await tab.click()
  await expect(tab).toHaveAttribute('aria-pressed', 'true')
  await expect(posters).toHaveCount(1)
  await expect(posters).toContainText('分级测试样片')
  expect(new URL(page.url()).searchParams.get('category')).toBe('里番')
  const input = page.getByLabel('搜索片名、演员或导演')
  await input.fill('分级测试')
  await input.press('Enter')
  await expect(page).toHaveURL(/q=/)
  await expect(posters).toHaveCount(1)
  await expect(page.getByLabel('精选影片')).toHaveCount(0)
  await posters.locator('.save').click()
  await posters.locator('a').evaluate((link: HTMLAnchorElement) => {
    const film = new URL(link.href).searchParams.get('film')!
    const entry = { time: 10, duration: 30, at: Date.now(), label: '第1集', episode: 'n1', route: '1' }
    localStorage.setItem('tvhub.vod.history', JSON.stringify({ [film]: entry }))
  })
  await page.getByRole('button', { name: '全部', exact: true }).click()
  await expect(input).toHaveValue('')
  await expect(posters).toHaveCount(4)
  await page.goto('/vod?view=2')
  await expect(tab).toBeVisible()
  await expect(posters).toHaveCount(0)
  await tab.click()
  await expect(posters).toContainText('分级测试样片')
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByTitle('删除观看记录').click()
  await expect(posters).toHaveCount(0)
  await expect(tab).toHaveAttribute('aria-pressed', 'true')
  await page.goto('/vod?view=1')
  await expect(tab).toBeVisible()
  await expect(posters).toHaveCount(0)
  await tab.click()
  await expect(posters).toContainText('分级测试样片')
  await page.goto('/admin')
  await settings.click()
  const [movie] = await find()
  const detail = '/api/vod/' + movie.film
  const data = await (await page.request.get(detail)).json()
  const path = data.routes[0].episodes[0].path
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  expect(await find()).toHaveLength(0)
  await page.goto('/vod?category=里番')
  await expect(posters).toHaveCount(4)
  await expect(tab).toHaveCount(0)
  await expect(page).toHaveURL(/\/vod$/)
  for (const url of [detail, detail + '/poster', path])
    expect((await page.request.get(url)).status()).toBe(404)
})

phoneTest('管理员可预览关键词、管理片源黑白名单并单独放行已隐藏影片', async ({ page, preview }) => {
  const api = '/api/admin/vod-rules'
  const headers = { 'X-TVHub': '1' }
  const data = { kind: 'keywords', words: ['星海'] }
  const post = (body: object, h: Record<string, string> = headers) =>
    page.request.post(api, { data: body, headers: h })
  const count = async (q: string, category = '') =>
    (await (await page.request.get('/api/vod?' + new URLSearchParams({ q, category }))).json()).total
  expect((await page.request.get(api)).status()).toBe(401)
  expect((await page.request.get(api + '/films?q=分级')).status()).toBe(401)
  expect((await page.request.post(api + '/preview', { data, headers })).status()).toBe(401)
  expect((await post(data)).status()).toBe(401)
  await page.setViewportSize({ width: 375, height: 780 })
  await page.goto('/admin')
  const password = readFileSync(join(preview.work, 'data/initial-admin.txt'), 'utf8')
    .split('\n')[1]
    .split(' ')[1]
  await page.getByLabel('密码', { exact: true }).fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('片库设置').click()
  expect((await post(data, {})).status()).toBe(403)
  expect((await post(data, { ...headers, Origin: 'https://example.org' })).status()).toBe(403)
  expect((await post({ kind: 'source', source: 1, mode: 'show' })).status()).toBe(400)
  expect((await post({ kind: 'keywords', words: [null] })).status()).toBe(400)
  const source = page.getByLabel('模拟片库 的片源规则')
  await source.selectOption('hide')
  await expect(source).toHaveValue('hide')
  expect(await count('星海')).toBe(0)
  page.once('dialog', (dialog) => dialog.accept())
  await source.selectOption('show')
  await expect(source).toHaveValue('show')
  expect(await count('分级测试样片')).toBe(0)
  expect(await count('分级测试样片', '里番')).toBe(1)
  await source.selectOption('auto')
  await expect(source).toHaveValue('auto')
  expect(await count('分级测试样片', '里番')).toBe(0)
  await button('单片例外').click()
  await page.getByLabel('搜索片库影片').fill('分级测试')
  await button('搜索影片').click()
  const film = page.getByLabel(/分级测试样片.*单片规则/)
  await page.getByText('查看生效规则').click()
  await expect(page.getByText(/模拟片库 · 自动识别为成人影片/)).toBeVisible()
  await film.selectOption('show')
  await expect(film).toHaveValue('show')
  expect(await count('分级测试样片')).toBe(0)
  expect(await count('分级测试样片', '里番')).toBe(1)
  await button('关键词屏蔽').click()
  const words = page.getByLabel('屏蔽关键词')
  await words.fill('星海，星海')
  await button('预览命中').click()
  await expect(page.getByText(/本机片库共命中/)).toContainText('1 部影片')
  expect(await count('星海')).toBe(1)
  await button('保存关键词').click()
  await expect(words).toHaveValue('星海')
  expect(await count('星海')).toBe(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy()
  await page.reload()
  await button('片库设置').click()
  await button('单片例外').click()
  await expect(film).toHaveValue('show')
  await film.selectOption('auto')
  await expect(film).toHaveCount(0)
  await button('关键词屏蔽').click()
  await expect(words).toHaveValue('星海')
  await words.fill('')
  await button('清空关键词').click()
  await expect.poll(() => count('星海')).toBe(1)
  expect(await count('分级测试样片', '里番')).toBe(0)
})

phoneTest('只有管理员可修改手机下载保留时间，保存后刷新生效且不缩短已有任务', async ({ page, preview }) => {
  const endpoint = '/api/admin/phone-retention'
  const headers = { 'X-TVHub': '1' }
  const post = (hours: unknown, extra: Record<string, string> = headers) =>
    page.request.post(endpoint, { headers: extra, data: { hours } })
  expect((await post(12)).status()).toBe(401)
  const start = async (title: string) => {
    await page.goto('/')
    const href = await page.locator('.poster a[title="' + title + '"]').getAttribute('href')
    await page.goto(href!)
    await page.getByRole('button', { name: '下载到手机', exact: true }).click()
  }
  const jobs = page.getByRole('dialog', { name: '手机下载中心' }).getByRole('listitem')
  await start('星海列车')
  await expect(jobs).toContainText('48 小时后过期')
  await page.goto('/admin')
  const password = readFileSync(join(preview.work, 'data/initial-admin.txt'), 'utf8')
    .split('\n')[1]
    .split(' ')[1]
  await page.getByLabel('密码', { exact: true }).fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const settings = page.getByRole('button', { name: '缓存设置' })
  await settings.click()
  const field = page.getByLabel('视频保留时间（小时）')
  await expect(field).toHaveValue('48')
  expect((await post(12, {})).status()).toBe(403)
  expect((await post(12, { ...headers, Origin: 'https://example.org' })).status()).toBe(403)
  for (const bad of [0, -1, 1.5, 721, '48', null]) expect((await post(bad)).status()).toBe(400)
  expect((await (await page.request.get('/api/admin')).json()).phoneRetentionHours).toBe(48)
  await field.fill('12')
  await page.getByRole('button', { name: '保存时间' }).click()
  await expect(page.getByRole('status')).toContainText('保留 12 小时')
  await page.reload()
  await settings.click()
  await expect(field).toHaveValue('12')
  await start('远山与河流')
  await expect(jobs.filter({ hasText: '远山与河流' })).toContainText('12 小时后过期')
  await expect(jobs.filter({ hasText: '星海列车' })).toContainText('48 小时后过期')
  expect((await post(48)).ok()).toBeTruthy()
})

test('下载队列按状态筛选并打开本地播放', async ({ page }) => {
  await page.goto('/vod?downloads=1')
  await expect(page.locator('.job')).toHaveCount(3)
  await page.getByLabel('搜索下载任务').fill('暮色飞船')
  await expect(page.locator('.job')).toHaveCount(1)
  await page.getByRole('button', { name: '本地播放' }).click()
  await expect(page.getByRole('dialog', { name: '本地播放' })).toBeVisible()
  await page.getByLabel('关闭本地播放').click()
  await expect(page.getByRole('dialog', { name: '本地播放' })).toBeHidden()
})

test('局域网电脑窄窗口不显示手机下载，直接访问管理页不请求队列', async ({ page }) => {
  let requests = 0
  page.on('request', (r) => {
    if (r.url().includes('/api/downloads')) requests++
  })
  await page.route('**/api/status', (r) => r.fulfill({ json: { api: 2, service: 'TVHub', local: false } }))
  await page.setViewportSize({ width: 320, height: 680 })
  await page.goto('/')
  const href = await page.locator('.poster a[title="星海列车"]').getAttribute('href')
  await page.goto(href!)
  await expect(page.getByRole('button', { name: '播放设置' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^(下载到手机|手机下载中心)$/ })).toHaveCount(0)
  await expect(page.getByRole('link', { name: '下载管理' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '下载视频' })).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321)
  await page.goto('/vod?downloads=1')
  await expect(page.getByText(/请在服务电脑上用/)).toBeVisible()
  await expect(page.getByText(/下载到手机/)).toHaveCount(0)
  await expect(page.locator('.job')).toHaveCount(0)
  expect(requests).toBe(0)
})

test.describe('触屏下载', () => {
  test.use({ hasTouch: true, isMobile: true })
  test('关闭手机下载后可继续查看原进度，取消准备才释放任务', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const requests: string[] = []
    let done = 263
    let selection = { film: '', path: '' }
    await page.route('**/api/phone-downloads**', (route) => {
      const path = new URL(route.request().url()).pathname.split('/phone-downloads')[1]
      requests.push(route.request().method() + path)
      if (path.endsWith('/cancel')) return route.fulfill({ status: 204 })
      if (!path) selection = route.request().postDataJSON()
      const info = {
        film: selection.film,
        part: selection.path.slice('/media/'.length),
        title: '远山与河流',
        token: 'original',
        mode: 'merge',
        state: 'preparing',
        done,
        total: 1703,
        bytes: 215600000,
      }
      return route.fulfill({ json: path ? [info] : info })
    })
    await page.goto('/')
    const href = await page.locator('.poster a[title="远山与河流"]').getAttribute('href')
    await page.goto(href!)
    const open = page.getByRole('button', { name: '下载到手机', exact: true })
    const dialog = page.getByRole('dialog', { name: '手机下载中心' })
    await open.tap()
    await expect(dialog.getByRole('status')).toContainText('263 / 1703')
    await dialog.getByLabel('关闭手机下载').tap()
    await expect(dialog).toBeHidden()
    done = 300
    await open.tap()
    await expect(dialog.getByRole('status')).toContainText('300 / 1703')
    expect(requests.filter((r) => r.startsWith('POST'))).toEqual(['POST'])
    await dialog.getByRole('button', { name: '取消准备' }).tap()
    await expect
      .poll(() => requests.filter((r) => r.startsWith('POST')))
      .toEqual(['POST', 'POST/original/cancel'])
    await expect(dialog).toBeHidden()
  })

  test('批量勾选分集，切换影片和刷新后可从顶部继续逐集保存', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 680 })
    await page.route('**/api/status', (r) => r.fulfill({ json: { api: 2, service: 'TVHub', local: false } }))
    await page.goto('/')
    const href = await page.locator('.poster a[title="山谷日记"]').getAttribute('href')
    const movie = await page.locator('.poster a[title="星海列车"]').getAttribute('href')
    await page.goto(href!)
    const open = page.getByRole('button', { name: '下载到手机', exact: true })
    await open.tap()
    const dialog = page.getByRole('dialog', { name: '手机下载中心' })
    const parts = dialog.locator('.parts button')
    await expect(parts.first()).toHaveAttribute('aria-pressed', 'true')
    await parts.nth(1).tap()
    const batch = page.waitForResponse((r) => r.url().endsWith('/phone-downloads/batch'))
    await dialog.getByRole('button', { name: '加入下载中心 · 2 集' }).tap()
    expect((await batch).ok()).toBeTruthy()
    const jobs = dialog.getByRole('listitem')
    await expect(jobs).toHaveCount(2)
    await expect(jobs.first()).toContainText('第1集')
    await expect(jobs.nth(1)).toContainText('第2集')
    await dialog.getByLabel('关闭手机下载').tap()
    await open.tap()
    await expect(parts.nth(1)).toBeDisabled()
    await dialog.getByLabel('关闭手机下载').tap()
    await page.goto(movie!)
    await open.tap()
    await expect(jobs).toHaveCount(3)
    await page.reload()
    await page.getByRole('button', { name: '手机下载中心' }).tap()
    await expect(jobs).toHaveCount(3)
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321)
    for (const n of [1, 2]) {
      const job = jobs.filter({ hasText: '第' + n + '集' })
      const save = page.waitForEvent('download')
      await job.getByRole('link', { name: '保存 MP4' }).tap()
      const file = await save
      expect(file.suggestedFilename()).toContain('第' + n + '集')
      expect(await file.failure()).toBeNull()
      await job.getByRole('button', { name: '移除' }).tap()
      await expect(job).toHaveCount(0)
    }
    await expect(jobs).toHaveCount(1)
    await expect(jobs).toContainText('星海列车')
  })

  for (const [title, mode] of [
    ['星海列车', 'mp4'],
    ['远山与河流', 'merge'],
    ['暮色飞船', 'saved'],
  ]) {
    test('手机保存后离线播放 · ' + mode, async ({ page, browser, preview }) => {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.goto('/')
      const href = await page.locator('.poster a[title="' + title + '"]').getAttribute('href')
      await page.goto(href!)
      const button = page.getByRole('button', { name: '下载到手机', exact: true })
      await expect(button).toBeVisible()
      const bounds = await button.boundingBox()
      // Font widths vary across platforms. Check the label really fits on one line.
      expect(
        await button.evaluate((el) => {
          const range = new Range()
          range.selectNodeContents(el.lastChild!)
          return range.getClientRects().length === 1 && el.scrollWidth <= el.clientWidth + 1
        }),
      ).toBe(true)
      expect(bounds!.height).toBeLessThanOrEqual(48)
      const response = page.waitForResponse(
        (r) => r.url().endsWith('/api/phone-downloads') && r.request().method() === 'POST',
      )
      await button.tap()
      const ticket = await (await response).json()
      expect(ticket.mode).toBe(mode)
      const dialog = page.getByRole('dialog', { name: '手机下载中心' })
      const save = dialog.getByRole('link', { name: '保存 MP4' })
      await expect(save).toBeVisible({ timeout: 20000 })
      if (mode === 'merge') {
        await dialog.getByLabel('关闭手机下载').tap()
        await button.tap()
        await expect(save).toHaveAttribute('href', '/api/phone-downloads/' + ticket.token + '/file')
      }
      expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      const downloaded = page.waitForEvent('download')
      await save.tap()
      const file = await downloaded
      expect(file.suggestedFilename()).toContain(title)
      expect(file.suggestedFilename()).toMatch(/\.mp4$/)
      // Windows WebKit can't read file: media under Playwright's non-ASCII test-name directory.
      // The server fixture cleans this private staging directory after the browser closes.
      const folder = mkdtempSync(join(preview.work, 'offline-'))
      const dest = join(folder, 'movie.mp4')
      await file.saveAs(dest)
      if (mode === 'saved') {
        const list = await (await page.request.get(preview.url + '/api/downloads')).json()
        const job = list.jobs.find((x: { state: string }) => x.state === 'done')
        expect(readFileSync(dest).equals(readFileSync(join(list.directory, job.file)))).toBe(true)
      }
      const offline = await browser.newContext({ offline: true })
      try {
        const player = await offline.newPage()
        const html = join(folder, 'offline.html')
        writeFileSync(html, '<video src="movie.mp4" muted autoplay playsinline></video>')
        await player.goto(pathToFileURL(html).href)
        const video = player.locator('video')
        await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).currentTime)).toBeGreaterThan(0)
        expect(await video.evaluate((v) => (v as HTMLVideoElement).duration)).toBeGreaterThan(30)
        await video.evaluate((node) => {
          const player = node as HTMLVideoElement
          player.currentTime = 22
        })
        await expect
          .poll(() =>
            video.evaluate((node) => {
              const player = node as HTMLVideoElement
              return !player.seeking && player.currentTime >= 22
            }),
          )
          .toBe(true)
      } finally {
        await offline.close()
      }
    })
  }
})

test('管理员在手机上勾选并导出来源，预览导入文件后只添加新来源', async ({ page, preview }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const endpoint = '/api/admin/add'
  const headers = { 'X-TVHub': '1' }
  const store = { kind: 'store', title: '分享的多仓', address: 'https://media.tvhub.test/stores.json?demo=1' }
  const data = { kind: 'file', sources: [store] }
  expect((await page.request.post(endpoint, { headers, data })).status()).toBe(401)
  await page.goto('/admin')
  const password = readFileSync(join(preview.work, 'data/initial-admin.txt'), 'utf8')
    .split('\n')[1]
    .split(' ')[1]
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.getByLabel('密码', { exact: true }).fill(password)
  await button('登录').click()
  await button('导出来源').click()
  expect((await page.request.post(endpoint, { data })).status()).toBe(403)
  expect(
    (
      await page.request.post(endpoint, { data, headers: { ...headers, Origin: 'http://external.test' } })
    ).status(),
  ).toBe(403)
  expect(
    (
      await page.request.post(endpoint, {
        headers,
        data: { kind: 'file', sources: [{ ...store, address: 'http://127.0.0.1/' }] },
      })
    ).status(),
  ).toBe(400)
  const modal = page.getByRole('dialog')
  await expect(button('下载文件')).toBeDisabled()
  await modal.getByLabel('筛选类型').selectOption('epg')
  await modal.getByLabel('全选当前列表').check()
  await modal.getByLabel('筛选类型').selectOption('')
  await modal.getByLabel('模拟片库').check()
  await expect(modal.getByText('已选 2 条')).toBeVisible()
  expect(await modal.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
  const downloading = page.waitForEvent('download')
  await button('下载文件').click()
  const download = await downloading
  const buffer = readFileSync(await download.path())
  const file = JSON.parse(buffer.toString())
  expect(file.sources.map((s: { kind: string }) => s.kind)).toEqual(['epg', 'vod'])
  await button('多仓订阅').click()
  await button('导入来源').click()
  const input = modal.getByLabel('选择来源文件')
  const upload = (buffer: Buffer) =>
    input.setInputFiles({ name: download.suggestedFilename(), mimeType: 'application/json', buffer })
  await upload(Buffer.from('{'))
  await expect(modal.getByRole('alert')).toContainText('JSON')
  await upload(buffer)
  await expect(modal.getByText('跳过 2 条重复')).toBeVisible()
  await expect(button('确认导入')).toBeDisabled()
  file.sources.push(store, store)
  await upload(Buffer.from(JSON.stringify(file)))
  await expect(modal.getByText('已选 1 条')).toBeVisible()
  await expect(modal.getByText('含参数')).toBeVisible()
  await button('确认导入').click()
  await expect(page.getByText('已添加 1 个来源，跳过 3 个重复来源')).toBeVisible()
  await expect(page.getByText('分享的多仓', { exact: true })).toBeVisible()
  await expect(page.getByText('上次扫描新增 1 个来源')).toBeVisible()

  // Observe batching without scheduling dozens of scans on the shared preview.
  const batches: number[] = []
  await page.route('**/api/admin/add', async (route) => {
    const { sources } = route.request().postDataJSON()
    batches.push(sources.length)
    await route.fulfill({ json: { added: sources.length, skipped: 0 } })
  })
  await button('导入来源').click()
  const text = Array.from({ length: 31 }, (_, i) => '直播,测试' + i + ',https://media.tvhub.test/' + i).join(
    '\n',
  )
  await input.setInputFiles({ name: '测试.txt', mimeType: 'text/plain', buffer: Buffer.from(text) })
  await expect(modal.getByText('已选 31 条')).toBeVisible()
  await button('确认导入').click()
  await expect(page.getByText('已添加 31 个来源，跳过 0 个重复来源')).toBeVisible()
  expect(batches).toEqual([30, 1])
})
