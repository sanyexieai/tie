<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { dimensionNames, dimensionTag, parseDimension } from '@/services/knowledge-dimensions'

const props = defineProps<{ known: string[]; tags: string[]; local?: boolean }>()
const emit = defineEmits<{ add: [tag: string] }>()
const opened = ref(false)
const key = ref('project')
const custom = ref('')
const value = ref('')
const selected = computed(() => key.value || custom.value)
const shareTag = ref(false)
const portableDevice = computed(() => !props.local && selected.value.trim().toLowerCase() === 'device')
watch([selected, () => props.tags, opened], () => { shareTag.value = false })
const candidate = computed(() => dimensionTag(selected.value, value.value))
const options = computed(() => props.known.map(parseDimension)
  .filter(part => part && part.key === selected.value && !props.tags.includes(part.key + ':' + part.value))
  .map(part => part!.value).filter(v => v.toLowerCase().includes(value.value.trim().toLowerCase())).slice(0, 6))

function add(item: string) {
  const tag = dimensionTag(selected.value, item)
  if (!tag || (portableDevice.value && !shareTag.value)) return
  emit('add', tag)
  value.value = ''
}
</script>

<template>
  <button class="tag-suggest-trigger" type="button" :aria-expanded="opened" @click="opened = !opened">＋ 维度</button>
  <div v-if="opened" class="dimension-picker" role="group" aria-label="添加文档维度" @keydown.esc.stop="opened = false">
    <select v-model="key" aria-label="维度类型" @change="value = ''">
      <option v-for="[id, label] in dimensionNames" :key="id" :value="id">{{ label }}</option>
      <option value="">自定义</option>
    </select>
    <input v-if="!key" v-model="custom" aria-label="自定义维度名" placeholder="维度名" />
    <input v-model="value" aria-label="维度值" :placeholder="key === 'device' ? '如 办公电脑' : '输入名称，回车添加'" @keydown.enter.prevent="add(value)" />
    <button type="button" :disabled="!candidate || (portableDevice && !shareTag)" @click="add(value)">添加</button>
    <button type="button" @click="opened = false">完成</button>
    <button v-for="item in options" :key="item" type="button" :disabled="portableDevice && !shareTag" @click="add(item)">{{ item }}</button>
    <label v-if="portableDevice"><input type="checkbox" v-model="shareTag" /> 将设备名作为标签随本页保存，读者可见</label>
    <small v-if="portableDevice">只想自己在当前设备上看到，请用「关联对象 → 设备 → 仅此设备」。</small>
    <small v-if="value && !candidate">请使用简短名称，支持文字、数字及 - _ . @，不含空格。</small>
    <small v-else>{{ local ? '此页保存在本机，可按需复制到云端。' : '此页沿用所在工作区的同步设置。' }}维度只用于整理，不改变访问权限。</small>
  </div>
</template>

<style scoped>
.dimension-picker { flex-basis: 100%; display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 8px 0; font-size: 13px; }
.dimension-picker :is(select,input,button) { border-radius: 6px; border: 1px solid var(--border); padding: 5px 8px; background: var(--bg-elevated); color: var(--text); max-width: 100%; }
.dimension-picker input:not([type=checkbox]) { width: 154px; }
.dimension-picker label { display:flex; align-items:center; gap:4px; font-size:13px; }
.dimension-picker button:disabled { opacity: .5; }
.dimension-picker small { flex-basis: 100%; color: var(--text-muted); }
</style>
