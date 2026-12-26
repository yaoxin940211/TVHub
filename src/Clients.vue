<script setup lang="ts">
import { ref } from 'vue'
import { Copy, KeyRound, Trash2, UserPlus } from '@lucide/vue'
type Viewer = { id: string; name: string }
const props = defineProps<{ users: Viewer[]; lan: string[]; port: number }>()
const emit = defineEmits<{ changed: [] }>()
const host = ref(
  props.lan.includes(location.hostname) ? location.hostname : props.lan[0] || location.hostname,
)
const name = ref(''),
  password = ref(''),
  busy = ref(false),
  notice = ref(''),
  error = ref(''),
  reset = ref<Viewer>()
const links = [
  ['直播订阅', '/live.m3u'],
  ['XMLTV 节目单', '/epg.xml'],
  ['Emby 服务器', ''],
]
function address(path: string) {
  return 'http://' + host.value + ':' + props.port + path
}
async function copy(input: HTMLInputElement) {
  input.select()
  try {
    if (navigator.clipboard) await navigator.clipboard.writeText(input.value)
    else if (!document.execCommand('copy')) throw Error()
    notice.value = '已复制地址'
  } catch {
    notice.value = '请长按选中的地址复制'
  }
}
function edit(u?: Viewer) {
  reset.value = u
  name.value = u?.name || ''
  password.value = notice.value = error.value = ''
}
async function submit(remove?: Viewer) {
  if (remove && !confirm('删除「' + remove.name + '」及其观看进度？')) return
  busy.value = true
  try {
    const r = await fetch('/api/admin/viewers', {
      method: 'POST',
      headers: { 'X-TVHub': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: remove ? 'delete' : reset.value ? 'reset' : 'add',
        id: remove?.id || reset.value?.id,
        name: name.value,
        password: password.value,
      }),
    })
    if (!r.ok) throw Error((await r.json()).error || '操作失败，请重新登录')
    const text = remove ? '已删除账号' : reset.value ? '已重置密码，旧设备需重新登录' : '已添加观看账号'
    edit()
    notice.value = text
    emit('changed')
  } catch (e: any) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <div class="clients">
    <section class="panel">
      <h3>局域网连接</h3>
      <p class="sub">VLC 和 APTV 使用直播订阅。VidHub 请选择 Emby，输入服务器地址和观看账号。</p>
      <select v-if="lan.length > 1" v-model="host" aria-label="选择网卡">
        <option v-for="ip in lan" :key="ip">{{ ip }}</option>
      </select>
      <label v-for="[title, path] of links" :key="title"
        >{{ title }}
        <span
          ><input
            readonly
            :value="address(path)"
            @click="($event.target as HTMLInputElement).select()" /><button
            :aria-label="'复制' + title"
            @click="copy(($event.currentTarget as HTMLElement).previousElementSibling as HTMLInputElement)"
          >
            <Copy :size="16" /></button
        ></span>
      </label>
    </section>
    <section class="panel">
      <h3>观看账号</h3>
      <p class="sub">
        网页和 Emby 用同一账号同步进度。首次密码在服务电脑的 data\initial-viewer.txt
        中。重置密码将注销此账号的所有设备。
      </p>
      <div v-for="u in users" :key="u.id" class="account">
        <b>{{ u.name }}</b
        ><button :disabled="busy" @click="edit(u)"><KeyRound :size="15" />重置密码</button
        ><button :disabled="busy" :aria-label="'删除' + u.name" @click="submit(u)">
          <Trash2 :size="15" />
        </button>
      </div>
      <form @submit.prevent="submit()">
        <input
          v-model="name"
          required
          :readonly="!!reset"
          placeholder="观看账号"
          maxlength="32"
          autocomplete="off"
        /><input
          type="password"
          required
          v-model="password"
          minlength="10"
          maxlength="128"
          placeholder="密码至少 10 位"
          autocomplete="new-password"
        />
        <button class="primary" :disabled="busy">
          <UserPlus :size="16" />{{ reset ? '保存密码' : '添加账号' }}</button
        ><button type="button" v-if="reset" @click="edit()">取消</button>
      </form>
    </section>
  </div>
  <p class="teal" role="status">{{ notice }}</p>
  <p class="alert" v-if="error">{{ error }}</p>
</template>
<style scoped>
.clients {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 390px), 1fr));
  gap: 18px;
  margin-bottom: 15px;
}
section {
  padding: 22px;
  min-width: 0;
}
.sub {
  margin: 10px 0 18px;
  line-height: 1.7;
  overflow-wrap: anywhere;
}
label {
  display: block;
  font-size: 14px;
  margin-top: 12px;
}
span,
form,
.account {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}
input {
  min-width: 0;
  flex: 1;
  padding: 10px;
}
form {
  flex-wrap: wrap;
  margin-top: 20px;
}
form input {
  flex: 1 1 125px;
}
.account b {
  flex: 1;
  overflow-wrap: anywhere;
}
button {
  padding: 9px;
}
</style>
