# 验证片库改动

[database.ts](../src/database.ts) 负责初始化和兼容旧表。模块导入不得产生磁盘写入。`openLibrary` 将连接关联到当前进程的调度器，单元测试优先直接使用 `openDatabase`。

```ts
const db = openDatabase(':memory:', { defaults: false })
try {
  await seedLibrary(db)
  assert.equal(reader(db).web({ q: '星海' }).items.length, 1)
} finally {
  db.close()
}
```

完整例子见 [database.test.ts](../test/database.test.ts)。迁移测试先用临时目录创建旧结构，再升级并重新打开。验证旧数据、默认订阅去重和用户主动删除的来源。表结构变更和数据回填分别考虑中断重试。

- `data/tvhub.db` 保存来源、直播、片库、账号和进度。`data/quality.db` 保存播放健康记录。`downloads/.queue.db` 保存队列、设置和追剧，可能引用外部目录的绝对路径。
- 多线程测试用真实临时文件。先关闭工作线程，再关闭连接并清理，包括 WAL 和 SHM。用 [search.test.ts](../test/search.test.ts) 覆盖同步读取与线程读取。
- 实际迁移前停服并完整备份，另行安排维护窗口。开发验证绝不打开运行中的家庭数据库。
